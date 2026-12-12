// Builds the appeals acceptance corpus and writes data/appeals.json + .bin.
//
// 30 timeout appeals. From the fragments the arbiter first receives each
// disputed ply looks the same: a press reading with a face at or below the
// timeout line. The distinguishing evidence travels on an evidence channel:
//   MANUAL_STOP  an active clock-halt whose confirmation may arrive late
//                across packets. Its face proves whether the halt took effect
//                before the line.
//   EXPLAIN      a note written down after the fact. No timing authority.
// A naive "every appeal is a timeout" classifier lights up all 30; the truth
// is mixed (overturn / uphold / retain).
//
// Flagship pair (same batch, identical first fragments, both photos show a
// timeout):
//   A2  active stop, face > 0 when the halt took effect (before the line),
//       confirmation delayed across packets -> overturn once supplemented.
//   A3  note only, on-site clock kept running to the line (press face <= 0)
//       -> uphold.
// With only one raw clock segment retrievable, src/appeals.js pulls A2 first
// because only an authoritative active stop can flip a ruling.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeFrame, FRAME_SIZE, SEC, MILLIS, KIND } from '../src/frames.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(here, '..', 'data');

const GAME = 1;
const EPOCH = 1735689600000;
const TIMEOUT_FACE_MS = 0;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

  // Split any face (including negative) into sign-correct seconds + 0..999 ms.
function splitFace(valueMs) {
  const sec = Math.floor(valueMs / 1000);
  return { sec, ms: valueMs - sec * 1000 };
}

function faceFrame({ game, player, seq, kind, valueMs, timestampMs }) {
  const { sec, ms } = splitFace(valueMs);
  return {
    game, player, seq, kind,
    totalMask: SEC | MILLIS, haveMask: SEC | MILLIS,
    seconds: sec, millis: ms, correction: 0, timestampMs,
  };
}

// The decisive corpus. `haltFaceMs` is the clock face the instant the halt
// took effect; null means the evidence is a note with no halt reading.
// `pending` marks an active stop whose declared millisecond slice has not
// arrived yet.
const CASES = [
  { id: 'A2', penaltyId: 'P2', ply: 9, evidence: 'manual_stop', haltFaceMs: 1200, pending: null, pressFaceMs: -300, photo: 'timeout', truth: true, flagship: 'late-active-stop' },
  { id: 'A3', penaltyId: 'P3', ply: 7, evidence: 'explanation', haltFaceMs: null, pending: null, pressFaceMs: -300, photo: 'timeout', truth: false, flagship: 'note-only-kept-running' },
];

function buildCases() {
  const rng = mulberry32(0xa11e);
  const cases = [...CASES];
  // Each appeal must sit on its own ply; two disputes on the same ply would
  // share (player, seq) keys on the press channel.
  const taken = new Set(cases.map((c) => c.ply));
  const pool = [];
  for (let ply = 3; ply <= 89; ply++) if (!taken.has(ply)) pool.push(ply);
  let p = 0;

  // Quantified mix so every decision branch is exercised. Every disputed
  // press looks like a timeout (face <= 0); the branches differ only in the
  // evidence channel. The overwhelming majority of tickets carry an active
  // stop command (they are the manual-stop acceptance set); A3 and a few
  // note-only controls are the exception.
  //   stop-before   authoritative active stop, face > 0  -> overturn
  //   stop-after    authoritative active stop, face <= 0 -> uphold
  //   stop-pending  active stop declared, ms slice still missing -> retain
  //   note          note only, no timing authority        -> uphold
  const mix = [
    ...Array(8).fill('stop-before'),
    ...Array(9).fill('stop-after'),
    ...Array(7).fill('stop-pending'),
    ...Array(4).fill('note'),
  ];
  // Shuffle deterministically so ids are not aligned to a category.
  for (let i = mix.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [mix[i], mix[j]] = [mix[j], mix[i]];
  }

  for (let n = 4; cases.length < 30; n++) {
    const category = mix[cases.length - CASES.length];
    let evidence;
    let haltFaceMs = null;
    let pending = null;
    let truth;
    if (category === 'stop-before') {
      evidence = 'manual_stop'; haltFaceMs = 200 + Math.floor(rng() * 9000); truth = true;
    } else if (category === 'stop-after') {
      evidence = 'manual_stop'; haltFaceMs = -1 - Math.floor(rng() * 9000); truth = false;
    } else if (category === 'stop-pending') {
      evidence = 'manual_stop'; haltFaceMs = 100 + Math.floor(rng() * 9000); pending = 'sec'; truth = true;
    } else {
      evidence = 'explanation'; truth = false;
    }
    cases.push({
      id: `A${n}`,
      penaltyId: `P${n}`,
      ply: pool[p++],
      evidence,
      haltFaceMs,
      pending,
      pressFaceMs: -1 - Math.floor(rng() * 6000),
      photo: rng() < 0.5 ? 'timeout' : 'positive',
      truth,
      category,
    });
  }
  return cases;
}

function evidenceFrames(c) {
  const player = c.ply % 2 === 1 ? 0 : 1;
  const seq = Math.ceil(c.ply / 2);
  const wall = EPOCH + c.ply * 7000;
  const kind = c.evidence === 'manual_stop' ? KIND.MANUAL_STOP : KIND.EXPLAIN;

  if (c.evidence === 'explanation') {
    return { frames: [{ game: GAME, player, seq, kind, totalMask: SEC | MILLIS, haveMask: SEC | MILLIS, seconds: 0, millis: 0, correction: 0, timestampMs: wall }], deferred: null };
  }
  if (c.pending) {
    const { sec } = splitFace(c.haltFaceMs);
    return { frames: [{ game: GAME, player, seq, kind, totalMask: SEC | MILLIS, haveMask: SEC, seconds: sec, millis: 0, correction: 0, timestampMs: wall }], deferred: null };
  }
  const { sec, ms } = splitFace(c.haltFaceMs);
  const secFrame = { game: GAME, player, seq, kind, totalMask: SEC | MILLIS, haveMask: SEC, seconds: sec, millis: 0, correction: 0, timestampMs: wall };
  const msFrame = { game: GAME, player, seq, kind, totalMask: SEC | MILLIS, haveMask: MILLIS, seconds: 0, millis: ms, correction: 0, timestampMs: wall };
  if (c.flagship === 'late-active-stop') {
    return { frames: [secFrame], deferred: msFrame };
  }
  return { frames: [secFrame, msFrame], deferred: null };
}

function buildDeliveries(cases) {
  const deliveries = [];
  let id = 0;
  const push = (frames, meta) => deliveries.push({ id: id++, frames, ...meta });
  push([
    faceFrame({ game: GAME, player: 0, seq: 0, kind: KIND.START, valueMs: 300000, timestampMs: EPOCH }),
    faceFrame({ game: GAME, player: 1, seq: 0, kind: KIND.START, valueMs: 300000, timestampMs: EPOCH }),
  ], { label: '开局钟面', batch: 'open' });

  const deferred = [];
  for (const c of cases) {
    const player = c.ply % 2 === 1 ? 0 : 1;
    const seq = Math.ceil(c.ply / 2);
    const wall = EPOCH + c.ply * 7000;
    const batch = c.flagship ? 'flagship' : 'corpus';
    // The resume reading and the press that looked like a timeout: this is
    // the fragment the arbiter sees first, and it is identical in shape for
    // every case (a press with face <= 0).
    push([
      faceFrame({ game: GAME, player, seq, kind: KIND.RESUME, valueMs: c.pressFaceMs + 5000, timestampMs: wall - 5000 }),
      faceFrame({ game: GAME, player, seq, kind: KIND.STOP, valueMs: c.pressFaceMs, timestampMs: wall }),
    ], { label: `${c.id} 争议手停钟`, batch, caseId: c.id, event: 'press' });
    const built = evidenceFrames(c);
    push(built.frames, { label: `${c.id} 现场取证`, batch, caseId: c.id });
    if (built.deferred) deferred.push({ caseId: c.id, frame: built.deferred });
  }
  // Late confirmations cross several intervening packets before landing.
  for (const d of deferred) {
    for (let i = 0; i < 5; i++) push([], { label: '转播空包', batch: 'transit' });
    push([d.frame], { label: `${d.caseId} 主动停钟·跨包晚确认`, batch: 'transit', lateFor: d.caseId });
  }
  return deliveries;
}

function main() {
  const cases = buildCases();
  const deliveries = buildDeliveries(cases);

  const penalties = cases.map((c) => ({
    id: c.penaltyId,
    game: GAME,
    ply: c.ply,
    kind: 'timeout_loss',
    note: `${c.id} 原判：争议手钟面归零判负`,
    issuedAt: EPOCH,
    resultBefore: '*',
  }));

  const appeals = cases.map((c) => ({
    id: c.id,
    penaltyId: c.penaltyId,
    game: GAME,
    ply: c.ply,
    color: c.ply % 2 === 1 ? 'white' : 'black',
    photos: [{
      kind: c.photo,
      label: c.photo === 'timeout' ? '现场钟照 · 表面超时' : '现场钟照 · 表盘仍有余量',
      showTimeout: c.photo === 'timeout',
    }],
    declaredEvidence: c.evidence,
    segment: { id: `seg:${c.id}`, ply: c.ply },
  }));

  const truth = {};
  for (const c of cases) {
    const player = c.ply % 2 === 1 ? 0 : 1;
    const seq = Math.ceil(c.ply / 2);
    // Independent timer stop/go baseline: the true wall-clock instants the
    // clock was running and halted, recorded off the arbiter's own timer.
    // `beforeLine` is what scoreBatch checks the ruling against.
    const pressWall = EPOCH + c.ply * 7000;
    const resumeWall = pressWall - 5000;
    const trueHaltWall = c.evidence === 'manual_stop' ? pressWall - 350 : pressWall;
    truth[c.id] = {
      stopBeforeLine: c.truth,
      haltFaceMs: c.haltFaceMs,
      pressFaceMs: c.pressFaceMs,
      evidence: c.evidence,
      pending: c.pending,
      flagship: c.flagship || null,
      stakePoints: c.flagship ? 3 : 1,
      baseline: {
        color: player === 0 ? 'white' : 'black',
        seq,
        resumeWallMs: resumeWall,
        pressWallMs: pressWall,
        trueHaltWallMs: trueHaltWall,
      },
    };
  }

  const corpus = {
    meta: {
      game: GAME,
      initialMs: 300000,
      incrementMs: 3000,
      plies: 90,
      count: cases.length,
      timeoutFaceMs: TIMEOUT_FACE_MS,
      activeStopCount: cases.filter((c) => c.evidence === 'manual_stop').length,
      noteOnlyCount: cases.filter((c) => c.evidence === 'explanation').length,
      pendingCount: cases.filter((c) => c.pending).length,
    },
    penalties,
    appeals,
    truth,
    flagships: [
      { id: 'A2', photo: 'timeout', truth: 'active stop before the line, confirmation delayed across packets' },
      { id: 'A3', photo: 'timeout', truth: 'note only, clock kept running to the line' },
    ],
    deliveries: deliveries.map((d) => ({
      id: d.id,
      label: d.label,
      batch: d.batch,
      caseId: d.caseId || null,
      lateFor: d.lateFor || null,
      frames: d.frames.map((f) => ({
        game: f.game, player: f.player, seq: f.seq, kind: f.kind,
        totalMask: f.totalMask, haveMask: f.haveMask,
        seconds: f.seconds, millis: f.millis, correction: f.correction,
        timestampMs: f.timestampMs,
      })),
    })),
  };

  const flat = deliveries.flatMap((d) => d.frames);
  const bytes = new Uint8Array(flat.length * FRAME_SIZE);
  flat.forEach((f, i) => bytes.set(encodeFrame(f), i * FRAME_SIZE));

  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'appeals.json'), JSON.stringify(corpus));
  fs.writeFileSync(path.join(dataDir, 'appeals.bin'), bytes);

  const flags = cases.filter((c) => c.flagship);
  console.log(`appeals: ${cases.length} cases, ${deliveries.length} deliveries, ${flat.length} frames, ${bytes.length} bytes`);
  console.log(`flagships: ${flags.map((c) => `${c.id}=${c.flagship}`).join(', ')}`);
}

main();
