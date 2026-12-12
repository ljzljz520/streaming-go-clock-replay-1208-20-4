// Throughput check: single-core, 50k plies/second.
// Builds a synthetic but valid clock feed (resume+stop per ply, occasional
// split stop), then times the full assembler+ledger path. Reports both
// whole-buffer ingestion and the worst chunked ingestion.

import { performance } from 'node:perf_hooks';
import { EventAssembler, encodeFrames, SEC, MILLIS, CORR, KIND } from '../src/frames.js';
import { Ledger, ReplaySession } from '../src/engine.js';
import { Chess } from 'chess.js';

const PLIES = Number(process.env.BENCH_PLIES || 50000);
const ROUNDS = Number(process.env.BENCH_ROUNDS || 5);
const INITIAL_MS = 300000;
const INCREMENT_MS = 3000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildFrames(plies) {
  const rng = mulberry32(0x51ed);
  const frames = [];
  const face = [INITIAL_MS, INITIAL_MS];
  frames.push({ game: 1, player: 0, seq: 0, kind: KIND.START, totalMask: SEC | MILLIS, haveMask: SEC | MILLIS, seconds: 300, millis: 0, correction: 0, timestampMs: 1 });
  frames.push({ game: 1, player: 1, seq: 0, kind: KIND.START, totalMask: SEC | MILLIS, haveMask: SEC | MILLIS, seconds: 300, millis: 0, correction: 0, timestampMs: 1 });
  for (let p = 1; p <= plies; p++) {
    const idx = p & 1 ? 0 : 1;
    const seq = Math.ceil(p / 2);
    const resume = face[idx];
    const think = 350 + Math.floor(rng() * 2600);
    const stop = resume - think;
    face[idx] = stop + INCREMENT_MS;
    frames.push(frame(idx, seq, KIND.RESUME, resume, p * 10));
    if (p % 1000 === 0) {
      const sec = Math.floor(stop / 1000);
      const ms = stop - sec * 1000;
      const correction = ms > 500 ? -17 : 17;
      frames.push({ game: 1, player: idx, seq, kind: KIND.STOP, totalMask: SEC | MILLIS | CORR, haveMask: SEC, seconds: sec, millis: 0, correction: 0, timestampMs: p * 10 });
      frames.push({ game: 1, player: idx, seq, kind: KIND.STOP, totalMask: SEC | MILLIS | CORR, haveMask: MILLIS, seconds: 0, millis: ms - correction, correction: 0, timestampMs: p * 10 });
      frames.push({ game: 1, player: idx, seq, kind: KIND.STOP, totalMask: SEC | MILLIS | CORR, haveMask: CORR, seconds: 0, millis: 0, correction, timestampMs: p * 10 });
    } else {
      frames.push(frame(idx, seq, KIND.STOP, stop, p * 10 + 5));
    }
  }
  return frames;
}

function frame(player, seq, kind, valueMs, ts) {
  const sec = Math.floor(valueMs / 1000);
  return {
    game: 1, player, seq, kind,
    totalMask: SEC | MILLIS, haveMask: SEC | MILLIS,
    seconds: sec, millis: valueMs - sec * 1000, correction: 0, timestampMs: ts,
  };
}

function buildGame(plies) {
  const chess = new Chess();
  const rng = mulberry32(0x1234);
  const out = [];
  for (let p = 0; p < plies; p++) {
    if (chess.isGameOver()) break;
    const legal = chess.moves({ verbose: true });
    const mv = legal[Math.floor(rng() * legal.length)];
    chess.move(mv);
    out.push({ san: mv.san });
  }
  return out;
}

function run(bytes, chunkSize) {
  const session = new ReplaySession({
    ledger: new Ledger({ initialMs: INITIAL_MS, incrementMs: INCREMENT_MS }),
    assembler: new EventAssembler(),
  });
  if (chunkSize >= bytes.length) {
    session.feed(bytes);
  } else {
    for (let o = 0; o < bytes.length; o += chunkSize) session.feed(bytes.subarray(o, o + chunkSize));
  }
  return session;
}

const frames = buildFrames(PLIES);
const bytes = encodeFrames(frames);
const framePerPly = frames.length / PLIES;

console.log(`frames=${frames.length} bytes=${bytes.length} plies=${PLIES}`);

// Warm up the JIT.
for (let i = 0; i < 2; i++) run(bytes, bytes.length);

const results = [];
for (const chunkSize of [bytes.length, 4096, 64, 7]) {
  const samples = [];
  for (let r = 0; r < ROUNDS; r++) {
    const t0 = performance.now();
    const s = run(bytes, chunkSize);
    const t1 = performance.now();
    const rows = s.replay().rows.length;
    if (rows !== PLIES) throw new Error(`expected ${PLIES} rows, got ${rows}`);
    samples.push(t1 - t0);
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  const best = samples[0];
  results.push({ chunkSize, median, best, pliesPerSec: (PLIES * 1000) / median });
  console.log(
    `chunk=${String(chunkSize).padStart(7)}  median=${median.toFixed(1)}ms  best=${best.toFixed(1)}ms  ` +
    `${((PLIES * 1000) / median).toFixed(0)} plies/s`,
  );
}

const worst = Math.min(...results.map((r) => r.pliesPerSec));
console.log(`\nsingle-core worst-case: ${worst.toFixed(0)} plies/s (target >= 50000)`);
if (worst < 50000) {
  console.error('FAIL: below 50k plies/s');
  process.exit(1);
}
console.log('PASS');
