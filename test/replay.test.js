import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  loadScore, loadBytes, runWhole, runGaps, compareTraces, eventTrace,
  handovers, checkHandovers, gapCuts,
} from '../src/harness.js';
import { EventAssembler } from '../src/frames.js';
import { Ledger, ReplaySession } from '../src/engine.js';

const score = loadScore(path.join(process.cwd(), 'data', 'score.json'));
const bytes = loadBytes(path.join(process.cwd(), 'data', 'stream.bin'));

const asFrame = (f) => ({
  game: f.game, player: f.player, seq: f.seq, kind: f.kind,
  totalMask: f.totalMask, haveMask: f.haveMask,
  seconds: f.seconds, millis: f.millis, correction: f.correction,
  timestampMs: f.timestampMs,
});

test('whole-stream decode confirms every ply', () => {
  const replay = runWhole(score, bytes).replay();
  assert.equal(replay.rows.length, score.meta.plies);
  assert.equal(replay.confirmedThroughPly, score.meta.plies);
});

test('every byte gap replays to the identical confirmed trace', () => {
  const baseTrace = eventTrace(runWhole(score, bytes));
  assert.ok(baseTrace.length >= score.meta.plies * 2);
  const replay = runGaps(score, bytes, gapCuts(bytes.length, { step: 1 }));
  assert.deepEqual(compareTraces(baseTrace, eventTrace(replay)), { ok: true, count: baseTrace.length });
});

test('jittered off-grid gaps replay to the identical confirmed trace', () => {
  const baseTrace = eventTrace(runWhole(score, bytes));
  for (const jitter of [1, 3, 7, 12]) {
    const cuts = gapCuts(bytes.length, { step: 1, jitter, seed: jitter * 97 + 1 });
    const replay = runGaps(score, bytes, cuts);
    assert.deepEqual(
      compareTraces(baseTrace, eventTrace(replay)),
      { ok: true, count: baseTrace.length },
      `jitter=${jitter}`,
    );
  }
});

test('random multi-cut chunkings replay identically', () => {
  const baseTrace = eventTrace(runWhole(score, bytes));
  let state = 0xabcdef;
  const rand = () => {
    state = (Math.imul(state ^ (state >>> 13), 0x5bd1e995) + 0x1234567) >>> 0;
    return state / 4294967296;
  };
  for (let round = 0; round < 50; round++) {
    const cuts = new Set();
    const n = 1 + Math.floor(rand() * 12);
    for (let i = 0; i < n; i++) cuts.add(1 + Math.floor(rand() * (bytes.length - 2)));
    const replay = runGaps(score, bytes, [...cuts].sort((a, b) => a - b));
    assert.deepEqual(
      compareTraces(baseTrace, eventTrace(replay)),
      { ok: true, count: baseTrace.length },
      `round=${round}`,
    );
  }
});

test('split timing field never moves the clock before all slices arrive', () => {
  const splitPly = score.cases.splitField.ply;
  const seq = Math.ceil(splitPly / 2);
  const playerIndex = splitPly % 2 === 1 ? 0 : 1;
  const color = playerIndex === 0 ? 'white' : 'black';

  const flat = score.feed.flatMap((d) => d.frames.map((f) => ({ ...asFrame(f), delivery: d.id })));
  const stopFrames = flat.filter(
    (f) => f.kind === 1 && f.seq === seq && f.player === playerIndex && f.delivery >= 0,
  );
  // The split stop is the only stop on this (player, seq).
  assert.equal(stopFrames.length, 3, 'expected three slices for the split stop');
  const firstStopIdx = flat.findIndex((f) => f === stopFrames[0]);

  const ledger = new Ledger({ initialMs: score.meta.initialMs, incrementMs: score.meta.incrementMs });
  const session = new ReplaySession({ ledger, assembler: new EventAssembler() });
  const feedFrames = (frames) => session.ingest(session.assembler.ingestFrames(frames));

  for (const f of flat.slice(0, firstStopIdx)) feedFrames([f]);
  assert.ok(ledger.currentFaces(1)[color], 'mover has a face before the split stop');

  // Seconds slice alone.
  feedFrames([stopFrames[0]]);
  assert.equal(rowHasStop(ledger, playerIndex, seq), false, 'seconds alone must not confirm');
  assert.equal(session.replay().rows.filter((r) => r.ply === splitPly).length, 0);
  assert.ok(ledger.currentFaces(1)[color].ms > 0, 'clock still has a face');

  // Seconds + milliseconds: producer declared a correction slice, so still partial.
  feedFrames([stopFrames[1]]);
  assert.equal(rowHasStop(ledger, playerIndex, seq), false, 'missing correction slice');
  assert.equal(session.director().pendingCount, 1, 'director sees the partial');
  assert.equal(session.replay().rows.filter((r) => r.ply === splitPly).length, 0);

  // Final correction slice completes it.
  feedFrames([stopFrames[2]]);
  assert.equal(rowHasStop(ledger, playerIndex, seq), true);
  const row = ledger.game(1).players[playerIndex].rows.get(seq);
  assert.equal(row.stopMs, score.plies[splitPly - 1].stopMs);
  assert.equal(session.replay().rows.find((r) => r.ply === splitPly).stopMs, score.plies[splitPly - 1].stopMs);
});

test('same-second presses stay on their own ply', () => {
  const session = runWhole(score, bytes);
  const [a, b] = score.cases.sameSecond.plies;
  const ra = session.replay().rows.find((r) => r.ply === a);
  const rb = session.replay().rows.find((r) => r.ply === b);
  assert.ok(ra && rb);
  assert.notEqual(ra.color, rb.color);
  assert.equal(ra.stopMs, score.plies[a - 1].stopMs);
  assert.equal(rb.stopMs, score.plies[b - 1].stopMs);
  // Both presses fell in the same wall-clock second, yet land on their real
  // plies with their own millisecond values.
  assert.equal(Math.floor(score.plies[a - 1].stopWall / 1000), Math.floor(score.plies[b - 1].stopWall / 1000));
  assert.notEqual(ra.stopMs, rb.stopMs);
});

test('handover clocks match the referee table within 10 ms', () => {
  const session = runWhole(score, bytes);
  const hs = handovers(session);
  assert.equal(hs.length, score.meta.plies);
  const result = checkHandovers(hs, score.referee, 10);
  assert.equal(result.checked, score.meta.plies);
  assert.deepEqual(result.errors, []);
});

test('60 spot checks around handovers match the referee within 10 ms', () => {
  const session = runWhole(score, bytes);
  const hs = handovers(session);
  let state = 0x2468;
  const rand = () => {
    state = (Math.imul(state ^ (state >>> 11), 0x27d4eb2d) + 0x165667b1) >>> 0;
    return state / 4294967296;
  };
  const picks = [];
  while (picks.length < 60) {
    const i = Math.floor(rand() * hs.length);
    if (!picks.includes(i)) picks.push(i);
  }
  let pairs = 0;
  for (const i of picks) {
    const h = hs[i];
    const ref = score.referee[h.ply - 1];
    for (const color of ['white', 'black']) {
      assert.ok(Math.abs(h.after[color] - ref.nextStart[color]) <= 10, `ply ${h.ply} ${color}`);
      pairs++;
    }
  }
  assert.equal(pairs, 120);
});

test('moves carry per-ply usage and a same-side increment', () => {
  const session = runWhole(score, bytes);
  for (const row of session.replay().rows) {
    const src = score.plies[row.ply - 1];
    assert.equal(row.usedMs, src.thinkMs, `ply ${row.ply} used`);
    assert.equal(row.incMs, score.meta.incrementMs);
    // Each side's first move resumes from the initial face, so nothing has
    // been credited yet; from seq 2 on, the resume equals that same side's
    // previous press plus the increment.
    const want = row.seq === 1 ? 0 : score.meta.incrementMs;
    assert.equal(row.credited.ms, want, `ply ${row.ply} credited`);
    assert.equal(row.credited.side, row.color);
    assert.equal(row.credited.exact, true);
  }
});

function rowHasStop(ledger, playerIndex, seq) {
  const row = ledger.game(1).players[playerIndex].rows.get(seq);
  return !!(row && row.hasStop);
}
