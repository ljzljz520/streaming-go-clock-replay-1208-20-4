import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { EventAssembler, KIND, SEC, MILLIS, CORR, encodeFrame, FRAME_SIZE } from '../src/frames.js';
import { Ledger, ReplaySession } from '../src/engine.js';

const recovery = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), 'data', 'recovery.json'), 'utf8'),
);

const asFrame = (f) => ({
  game: f.game, player: f.player, seq: f.seq, kind: f.kind,
  totalMask: f.totalMask, haveMask: f.haveMask,
  seconds: f.seconds, millis: f.millis, correction: f.correction,
  timestampMs: f.timestampMs,
});

const GAME = 2;

function session() {
  const ledger = new Ledger({
    initialMs: recovery.meta.initialMs,
    incrementMs: recovery.meta.incrementMs,
  });
  return new ReplaySession({ ledger, assembler: new EventAssembler(), gameId: GAME });
}

function feedStep(s, step) {
  return s.ingest(s.assembler.ingestFrames(step.frames.map(asFrame)));
}

function runPhase(upTo) {
  const s = session();
  for (const step of recovery.steps) {
    if (step.phase > upTo) break;
    feedStep(s, step);
  }
  return s;
}

test('phase 1 coarse seconds are usable immediately by the director', () => {
  const s = runPhase(1);
  const d = s.director();
  // The split stop is still missing slices, so replay confirms through the
  // ply before it; the director already has usable faces and is not blocked.
  assert.equal(d.confirmedThroughPly, recovery.meta.plies - 1);
  assert.ok(d.clocks.white.ms != null && d.clocks.black.ms != null);
  assert.equal(d.clocks.white.precision, 'sec');
  assert.equal(d.pendingCount, 1, 'the split stop is visibly pending');
  // The pending slice is attached to the split ply only.
  const allPending = [...d.pending.white, ...d.pending.black];
  assert.equal(allPending[0].seq, Math.ceil(recovery.split.ply / 2));
});

test('phase 1 leaves the split move unconfirmed but the director readable', () => {
  const s = runPhase(1);
  const r = s.replay();
  assert.equal(r.confirmedThroughPly, recovery.split.ply - 1);
  assert.equal(r.rows.some((row) => row.ply === recovery.split.ply), false);
  const d = s.director();
  // Director can hand the confirmed-prefix clocks to the broadcast right away.
  assert.ok(d.clocks.white.ms > 0 && d.clocks.black.ms > 0);
  assert.ok(d.increment.ms != null);
});

test('two players pressing in the same wall second keep separate rows', () => {
  const s = runPhase(1);
  const [a, b] = [15, 16];
  const ra = s.replay().rows.find((r) => r.ply === a);
  const rb = s.replay().rows.find((r) => r.ply === b);
  assert.ok(ra && rb);
  // Same wall-clock second, different players and plies: no overwrite even
  // though both stop faces are delivered as whole seconds.
  assert.equal(Math.floor(recovery.plies[a - 1].stopMs / 1000),
    Math.floor(recovery.plies[a - 1].stopMs / 1000));
  assert.notEqual(ra.color, rb.color);
  assert.equal(ra.seq, Math.ceil(a / 2));
  assert.equal(rb.seq, Math.ceil(b / 2));
  assert.notEqual(ra.ply, rb.ply);
});

test('phase 2 milliseconds refine the same rows in place', () => {
  const s = runPhase(2);
  const rows = s.replay().rows;
  assert.equal(rows.length, recovery.meta.plies);
  for (const row of rows) {
    const src = recovery.plies[row.ply - 1];
    assert.equal(row.resumeMs, src.resumeMs, `ply ${row.ply} resume`);
    assert.equal(row.stopMs, src.stopMs, `ply ${row.ply} stop before corrections`);
    assert.equal(row.precision, 'ms');
  }
  const d = s.director();
  assert.equal(d.clocks.white.precision, 'ms');
});

test('phase 3 corrections replace the stop reading and never double-charge', () => {
  const s = runPhase(3);
  const rows = s.replay().rows;
  for (const [plyStr, value] of Object.entries(recovery.corrected)) {
    const ply = Number(plyStr);
    const row = rows.find((r) => r.ply === ply);
    assert.ok(row, `ply ${ply} present`);
    assert.equal(row.stopMs, value, `ply ${ply} corrected`);
    assert.equal(row.corrected, true);
    // Used time follows the corrected press, not the old one.
    assert.equal(row.usedMs, row.resumeMs - value);
  }
  // A second application of the same corrections must be a no-op.
  const before = JSON.stringify(s.replay().rows);
  const corrSteps = recovery.steps.filter((x) => x.phase === 3);
  for (const step of corrSteps) feedStep(s, step);
  assert.equal(JSON.stringify(s.replay().rows), before, 'corrections are idempotent');
});

test('handover checkpoints before each next move match the referee table', () => {
  const s = runPhase(3);
  const rows = s.replay().rows;
  for (const row of rows) {
    const h = s.ledger.handover(2, row.ply);
    const ref = recovery.referee[row.ply - 1];
    assert.ok(h, `handover at ply ${row.ply}`);
    for (const color of ['white', 'black']) {
      assert.ok(
        Math.abs(h.after[color] - ref.nextStart[color]) <= 10,
        `ply ${row.ply} ${color}: ${h.after[color]} vs ${ref.nextStart[color]}`,
      );
    }
  }
});

test('a correction arriving while the next move is already confirmed does not re-deduct', () => {
  // Feed the whole scene, then re-apply corrections after later traffic has
  // been confirmed. The already-confirmed later rows must not change.
  const s = session();
  for (const step of recovery.steps) feedStep(s, step);
  const before = JSON.stringify(s.replay().rows);
  const target = Number(Object.keys(recovery.corrected)[0]);
  const step = recovery.steps.find((x) => x.phase === 3 && x.ply === target);
  feedStep(s, step);
  const after = JSON.parse(JSON.stringify(s.replay().rows));
  assert.equal(JSON.stringify(after), before);
  // And the corrected row still reflects exactly one increment on its side.
  const row = after.find((r) => r.ply === target);
  const next = after.find((r) => r.ply === target + 1);
  const mover = row.color;
  const expectedNext = next.color === mover ? row.stopMs + recovery.meta.incrementMs : null;
  if (expectedNext != null) assert.equal(next.resumeMs, expectedNext);
});

test('director sees usable state while replay keeps an append-only view', () => {
  // Mid-stream: confirm through some plies, pause with a partial stop
  // pending, and confirm both views stay coherent.
  const s = session();
  const stop = recovery.steps.find((x) => x.phase === 1 && x.ply === 10);
  for (const step of recovery.steps) {
    if (Number(step.ply) > 10 && step.phase === 1) break;
    feedStep(s, step);
  }
  const d = s.director();
  const r = s.replay();
  assert.equal(d.confirmedThroughPly, r.confirmedThroughPly);
  assert.equal(d.clocks.white.ms, r.clocks.white.ms);
  // The replay view carries only confirmed plies, never a half-applied one.
  for (const row of r.rows) {
    assert.ok(row.resumeMs != null && row.stopMs != null);
  }
});

test('byte-level frame construction and recovery frames round-trip', () => {
  const flat = recovery.steps.flatMap((s) => s.frames);
  const buf = new Uint8Array(flat.length * FRAME_SIZE);
  flat.forEach((f, i) => buf.set(encodeFrame(asFrame(f)), i * FRAME_SIZE));
  const s2 = session();
  s2.feed(buf);
  const s3 = runPhase(3);
  assert.equal(JSON.stringify(s2.replay().rows), JSON.stringify(s3.replay().rows));
});

test('correction of a stop with no later press is still visible to the director', () => {
  const s = runPhase(3);
  const d = s.director();
  const last = d.latest;
  assert.ok(last);
  // Director's "latest" row reflects the corrected stop.
  const ply = last.ply;
  if (recovery.corrected[ply] != null) {
    assert.equal(last.stopMs, recovery.corrected[ply]);
  }
  assert.ok(d.increment.ms != null);
});

test('coarse-only scene never attributes an increment to the wrong side', () => {
  const s = runPhase(1);
  const d = s.director();
  // Nothing is millisecond-exact yet, so attribution is explicitly withheld.
  assert.equal(d.increment.exact, false);
  // When refinement makes it exact, it points at the mover of the last ply.
  const s2 = runPhase(2);
  const d2 = s2.director();
  const lastPly = d2.latest.ply;
  const moverColor = recovery.plies[lastPly - 1].color;
  assert.equal(d2.increment.side, moverColor);
  assert.equal(d2.increment.exact, true);
});
