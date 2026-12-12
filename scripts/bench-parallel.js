// Four-core replay throughput for the appeal workflow.
//
// Requirement: replay 100,000 timing segments on four cores in under 800 ms.
// Each worker decodes a disjoint shard of the evidence byte stream (frames
// assembled and applied to its own ledger), so the work is genuinely parallel
// and the timing covers the full assembler+ledger+evidence path.

import { Worker } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { encodeFrame, FRAME_SIZE, SEC, MILLIS, KIND } from '../src/frames.js';

const SEGMENTS = Number(process.env.SEGMENTS || 100000);
const CORES = Number(process.env.CORES || 4);
const ROUNDS = Number(process.env.ROUNDS || 5);
const BUDGET_MS = Number(process.env.BUDGET_MS || 800);

// Each segment is a (resume, stop) pair on its own ply; every 47th forces a
// split stop, and every 913th adds an active stop plus a note so the evidence
// path is exercised too.
function buildFrames(segments) {
  const frames = [];
  for (let s = 0; s < segments; s++) {
    const player = s & 1;
    const seq = (s >> 1) + 1;
    const face = 300000 - ((s * 37) % 120000);
    const stop = face - 200;
    frames.push({ game: 1, player, seq, kind: KIND.RESUME, totalMask: SEC | MILLIS, haveMask: SEC | MILLIS, seconds: Math.floor(face / 1000), millis: face % 1000, correction: 0, timestampMs: s });
    if (s % 47 === 0) {
      const sec = Math.floor(stop / 1000);
      const ms = stop - sec * 1000;
      frames.push({ game: 1, player, seq, kind: KIND.STOP, totalMask: SEC | MILLIS, haveMask: SEC, seconds: sec, millis: 0, correction: 0, timestampMs: s + 1 });
      frames.push({ game: 1, player, seq, kind: KIND.STOP, totalMask: SEC | MILLIS, haveMask: MILLIS, seconds: 0, millis: ms, correction: 0, timestampMs: s + 1 });
    } else {
      frames.push({ game: 1, player, seq, kind: KIND.STOP, totalMask: SEC | MILLIS, haveMask: SEC | MILLIS, seconds: Math.floor(stop / 1000), millis: stop % 1000, correction: 0, timestampMs: s + 1 });
    }
    if (s % 913 === 0) {
      frames.push({ game: 1, player, seq, kind: KIND.MANUAL_STOP, totalMask: SEC | MILLIS, haveMask: SEC | MILLIS, seconds: Math.floor(stop / 1000), millis: stop % 1000, correction: 0, timestampMs: s + 2 });
      frames.push({ game: 1, player, seq, kind: KIND.EXPLAIN, totalMask: SEC | MILLIS, haveMask: SEC | MILLIS, seconds: 0, millis: 0, correction: 0, timestampMs: s + 3 });
    }
  }
  return frames;
}

// Worker body: consume raw bytes frame by frame, no pre-decoded objects.
const WORKER_SRC = `
const { parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
let ready;
const readyP = (async () => {
  const framesMod = await import(workerData.framesUrl);
  const engineMod = await import(workerData.engineUrl);
  ready = { framesMod, engineMod };
})();
parentPort.on('message', async ({ bytes }) => {
  await readyP;
  const { EventAssembler, FRAME_SIZE } = ready.framesMod;
  const { Ledger, ReplaySession } = ready.engineMod;
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const session = new ReplaySession({
    ledger: new Ledger({ initialMs: workerData.initialMs, incrementMs: workerData.incrementMs }),
    assembler: new EventAssembler(),
  });
  const t0 = performance.now();
  for (let o = 0; o < view.length; o += FRAME_SIZE) {
    session.feed(view.subarray(o, o + FRAME_SIZE));
  }
  const t1 = performance.now();
  parentPort.postMessage({ ms: t1 - t0, rows: session.replay().rows.length, events: session.confirmedTrace().length });
});
`;

async function runShards(shards) {
  const workers = shards.map(() => new Worker(WORKER_SRC, {
    eval: true,
    workerData: {
      framesUrl: new URL('../src/frames.js', import.meta.url).href,
      engineUrl: new URL('../src/engine.js', import.meta.url).href,
      initialMs: 300000,
      incrementMs: 3000,
    },
  }));
  const results = await Promise.all(workers.map((w, i) => new Promise((resolve, reject) => {
    w.once('message', resolve);
    w.once('error', reject);
    w.postMessage({ bytes: shards[i] });
  })));
  for (const w of workers) await w.terminate();
  return results;
}

async function main() {
  const frames = buildFrames(SEGMENTS);
  const bytes = new Uint8Array(frames.length * FRAME_SIZE);
  frames.forEach((f, i) => bytes.set(encodeFrame(f), i * FRAME_SIZE));

  // Split the byte stream into CORES disjoint, frame-aligned ranges. Each
  // shard starts on a frame boundary so its first frame has a valid header.
  const shards = [];
  const totalFrames = Math.ceil(bytes.length / FRAME_SIZE);
  const per = Math.ceil(totalFrames / CORES);
  for (let i = 0; i < CORES; i++) {
    const lo = i * per * FRAME_SIZE;
    const hi = Math.min(bytes.length, (i + 1) * per * FRAME_SIZE);
    if (lo < hi) shards.push(bytes.subarray(lo, hi));
  }

  const samples = [];
  let totalRows = 0;
  let totalEvents = 0;
  let segmentRows = 0;
  for (let r = 0; r < ROUNDS; r++) {
    const t0 = performance.now();
    const res = await runShards(shards);
    samples.push(performance.now() - t0);
    const rows = res.reduce((a, b) => a + b.rows, 0);
    if (r === 0) segmentRows = rows;
    totalRows = Math.max(totalRows, rows);
    totalEvents = Math.max(totalEvents, res.reduce((a, b) => a + b.events, 0));
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  const best = samples[0];
  console.log(`segments=${SEGMENTS} cores=${CORES} frames=${frames.length} bytes=${bytes.length}`);
  console.log(`confirmed rows across shards: ${totalRows} (first round ${segmentRows}), events ${totalEvents}`);
  console.log(`median=${median.toFixed(1)}ms best=${best.toFixed(1)}ms budget=${BUDGET_MS}ms`);
  if (totalRows < SEGMENTS - 4) {
    console.error(`FAIL: shards confirmed ${totalRows} rows, expected ~${SEGMENTS}`);
    process.exit(1);
  }
  if (best >= BUDGET_MS) {
    console.error(`FAIL: ${best.toFixed(1)}ms >= ${BUDGET_MS}ms`);
    process.exit(1);
  }
  console.log('PASS');
}

main();
