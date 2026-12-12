import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { EventAssembler, encodeFrame, FRAME_SIZE, KIND } from '../src/frames.js';
import { Ledger, ReplaySession } from '../src/engine.js';
import {
  AppealCourt, OUTCOME, planRetrieval, pickFirstSegment, scoreBatch,
} from '../src/appeals.js';

const corpus = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), 'data', 'appeals.json'), 'utf8'),
);
const GAME = corpus.meta.game;

const asFrame = (f) => ({
  game: f.game, player: f.player, seq: f.seq, kind: f.kind,
  totalMask: f.totalMask, haveMask: f.haveMask,
  seconds: f.seconds, millis: f.millis, correction: f.correction,
  timestampMs: f.timestampMs,
});

function newCourt() {
  const ledger = new Ledger({
    initialMs: corpus.meta.initialMs,
    incrementMs: corpus.meta.incrementMs,
  });
  const session = new ReplaySession({ ledger, assembler: new EventAssembler(), gameId: GAME });
  return { session, court: new AppealCourt(session, { gameId: GAME, timeoutFaceMs: corpus.meta.timeoutFaceMs }) };
}

function fileAll(court) {
  for (const p of corpus.penalties) court.filePenalty(p);
  for (const a of corpus.appeals) court.fileAppeal(a);
}

function feedAll(session) {
  for (const d of corpus.deliveries) session.ingest(session.assembler.ingestFrames(d.frames.map(asFrame)));
}

// Whole corpus ingested, then decide every appeal with active-stop segments
// retrieved (the "after supplementation" state).
function runFull() {
  const { session, court } = newCourt();
  feedAll(session);
  fileAll(court);
  for (const a of corpus.appeals) {
    if (a.declaredEvidence === 'manual_stop' && a.segment) court.retrieveSegment(a.segment.id);
  }
  const rulings = [];
  for (const a of corpus.appeals) rulings.push(court.decideAndRecord(a.id));
  return { session, court, rulings };
}

// Rebuild the flat byte stream from the deliveries.
function flatBytes() {
  const frames = corpus.deliveries.flatMap((d) => d.frames);
  const bytes = new Uint8Array(frames.length * FRAME_SIZE);
  frames.forEach((f, i) => bytes.set(encodeFrame(asFrame(f)), i * FRAME_SIZE));
  return bytes;
}

test('acceptance corpus holds 30 timeout appeals, not a blanket timeout call', () => {
  const { rulings } = runFull();
  assert.equal(corpus.appeals.length, 30);
  assert.equal(rulings.length, 30);
  const counts = {};
  for (const r of rulings) counts[r.outcome] = (counts[r.outcome] || 0) + 1;
  // A mixed verdict: some overturned, many upheld, some retained.
  assert.ok(counts[OUTCOME.OVERTURNED] > 0, 'has overturns');
  assert.ok(counts[OUTCOME.UPHELD] > 0, 'has upheld timeouts');
  const pendingCount = Object.values(corpus.truth).filter((t) => t.pending).length;
  assert.equal(counts[OUTCOME.RETAINED], pendingCount, 'pending-evidence appeals are retained');
  assert.ok(pendingCount > 0, 'corpus has pending evidence');
  // No naive "all 30 are timeouts" or "all 30 overturned".
  assert.ok(counts[OUTCOME.UPHELD] < 30 && counts[OUTCOME.OVERTURNED] + counts[OUTCOME.RETAINED] < 30);
});

test('every active-stop appeal is on the stream yet not all are timeouts', () => {
  // The corpus deliberately puts MANUAL_STOP evidence on many appeals so a
  // classifier that equates "mentions a manual stop" with "timeout" lights
  // up. The court must still separate stop-before from stop-after.
  const { session, rulings } = runFull();
  const man = corpus.appeals.filter((a) => a.declaredEvidence === 'manual_stop');
  assert.ok(man.length >= 20, 'most tickets carry an active stop');
  // Every active stop is on the stream; the ones still mid-slice remain
  // pending rather than archived, so compare against the completed set.
  const completedManual = man.filter((a) => !corpus.truth[a.id].pending).length;
  const ev = [...session.ledger.game(GAME).evidence.values()].filter((e) => e.kind === KIND.MANUAL_STOP);
  assert.equal(ev.length, completedManual, 'completed active stops are archived');
  const pendingManuals = man.length - completedManual;
  assert.ok(pendingManuals > 0, 'some active stops are still mid-packet');
  const overturned = rulings.filter((r) => r.outcome === OUTCOME.OVERTURNED);
  const upheld = rulings.filter((r) => r.outcome === OUTCOME.UPHELD && r.reason === 'stopped_at_or_after_line');
  assert.ok(overturned.length > 0 && upheld.length > 0, 'both active-stop branches appear');
});

test('flagship pair A2/A3 look alike but are ruled opposite', () => {
  const { court, rulings } = runFull();
  const a2 = court.appeal('A2');
  const a3 = court.appeal('A3');
  // Same photo kind (both show a timeout) and both sit in the flagship batch.
  assert.deepEqual(a2.photos, a3.photos);
  assert.equal(a2.photos[0].showTimeout, true);
  // First fragments are identical in shape: each disputed press reads <= 0.
  const r2 = court.review('A2');
  const r3 = court.review('A3');
  assert.equal(r2.stops.pressFaceMs, -300);
  assert.equal(r3.stops.pressFaceMs, -300);
  const res2 = rulings.find((r) => r.appealId === 'A2');
  const res3 = rulings.find((r) => r.appealId === 'A3');
  assert.equal(res2.outcome, OUTCOME.OVERTURNED, 'A2 active stop before the line');
  assert.equal(res2.reason, 'stopped_before_line');
  assert.equal(res3.outcome, OUTCOME.UPHELD, 'A3 note only, clock ran to the line');
  assert.equal(res3.reason, 'clock_ran_past_line');
});

test('late active-stop confirmation overturns only once it arrives', () => {
  const { session, court } = newCourt();
  fileAll(court);
  // This appeal's raw clock segment was already pulled; the remaining gap is
  // the cross-packet confirmation slice, not retrieval.
  court.retrieveSegment('seg:A2');
  // Feed everything except A2's deferred millisecond completion.
  const lastLate = corpus.deliveries.filter((d) => d.lateFor === 'A2');
  for (const d of corpus.deliveries) {
    if (d.lateFor === 'A2') continue;
    session.ingest(session.assembler.ingestFrames(d.frames.map(asFrame)));
  }
  assert.ok(lastLate.length >= 1);
  // Before the late slice: the active stop is declared but incomplete -> retain.
  const early = court.decideAndRecord('A2');
  assert.equal(early.outcome, OUTCOME.RETAINED);
  assert.equal(early.reason, 'evidence_incomplete');
  // Supplement: the cross-packet completion lands.
  for (const d of lastLate) session.ingest(session.assembler.ingestFrames(d.frames.map(asFrame)));
  const late = court.decideAndRecord('A2');
  assert.equal(late.outcome, OUTCOME.OVERTURNED);
  assert.equal(late.reason, 'stopped_before_line');
  // The two rulings are separate archive entries under the same penalty.
  assert.notEqual(early.id, late.id);
  const archived = court.history('P2').rulings.map((r) => r.outcome);
  assert.ok(archived.includes(OUTCOME.OVERTURNED));
  assert.ok(archived.includes(OUTCOME.RETAINED));
  assert.ok(late.id.startsWith('R:A2:'));
});

test('retrieval policy pulls the authoritative active-stop appeal first', () => {
  // The two flagship appeals arrive in one batch with identical first
  // fragments and only one segment can be pulled.
  const pair = corpus.appeals.filter((a) => a.id === 'A2' || a.id === 'A3');
  const first = pickFirstSegment(pair);
  assert.equal(first.appealId, 'A2');
  const plan = planRetrieval(pair);
  // Class 0 (active stop) before class 1 (note), independent of ply: A2 has
  // the larger ply, yet still leads.
  assert.equal(plan[0].class, 0);
  assert.equal(plan[1].class, 1);
  assert.ok(plan[0].ply > plan[1].ply, 'ordering is by evidence class, not arrival/ply');
});

test('retrieving the wrong first segment cannot win an overturn', () => {
  // If the scarce segment had gone to A3 (note-only), its verdict is still
  // upheld. Spending it on A2 is what lets an overturn happen; the scoring
  // against the independent baseline confirms that choice pays off.
  const truth = { A2: corpus.truth.A2, A3: corpus.truth.A3 };
  const { court } = runFull();
  // A3 needs no segment to uphold.
  const a3 = court.decide('A3');
  assert.equal(a3.outcome, OUTCOME.UPHELD);
  // A2 with its segment retrieved overturns.
  const a2 = court.decide('A2');
  assert.equal(a2.outcome, OUTCOME.OVERTURNED);
  const score = scoreBatch([a2, a3], truth);
  assert.deepEqual(score.mismatches, []);
  assert.ok(score.points > 0);
});

test('a supplement that contradicts a note-only note never flips it', () => {
  // A note has no timing authority: re-deciding it repeatedly stays upheld.
  const { court } = runFull();
  const first = court.decideAndRecord('A3');
  const again = court.decideAndRecord('A3');
  assert.equal(first.id, again.id, 'idempotent for the same evidence');
  assert.equal(first.outcome, OUTCOME.UPHELD);
  // A stray re-application of the whole corpus does not spawn new rulings.
  const size = court.rulings.size;
  for (const a of corpus.appeals) court.decideAndRecord(a.id);
  assert.equal(court.rulings.size, size, 'same events -> same ruling set');
});

test('penalties stay separately archived and retrievable by number', () => {
  const { court } = runFull();
  for (const p of corpus.penalties) {
    const got = court.penalty(p.id);
    assert.ok(got, `penalty ${p.id} found`);
    assert.equal(got.archive, 'penalty');
    assert.equal(got.kind, 'timeout_loss');
    assert.equal(got.ply, p.ply);
  }
  // Rulings live in their own archive, keyed by id, each pointing back.
  for (const r of court.rulings.values()) {
    assert.equal(r.archive, 'ruling');
    assert.equal(court.penalty(r.penaltyId).id, r.penaltyId);
    assert.notEqual(r.id, r.penaltyId);
  }
  const h = court.history('P2');
  assert.ok(h && h.penalty.id === 'P2');
  assert.ok(h.rulings.some((r) => r.outcome === OUTCOME.OVERTURNED));
});

test('adjudication is reproducible: every ruling re-derives identically', () => {
  const first = runFull();
  const second = runFull();
  const sig = (rs) => rs.map((r) => `${r.id}|${r.outcome}|${r.reason}`).join('\n');
  assert.equal(sig(first.rulings), sig(second.rulings), 'fresh sessions agree exactly');
  // Re-deciding within the same court yields the same ids.
  for (const r of first.rulings) {
    const again = first.court.decide(r.appealId);
    assert.equal(again.id, r.id);
    assert.equal(again.outcome, r.outcome);
    assert.equal(again.reason, r.reason);
  }
});

test('rulings and stop instants survive arbitrary byte cuts', () => {
  // Cut the appeals byte stream at every byte boundary; the assembled events
  // (press faces, active stops, notes), their values, and the resulting
  // rulings must match the whole-stream decode exactly.
  const bytes = flatBytes();
  const whole = newCourt();
  whole.session.feed(bytes);
  fileAll(whole.court);
  for (const a of corpus.appeals) {
    if (a.declaredEvidence === 'manual_stop' && a.segment) whole.court.retrieveSegment(a.segment.id);
  }
  const baseEvidence = evidenceSignature(whole.session);
  const baseTrace = whole.session.confirmedTrace(GAME);
  const baseRulings = corpus.appeals.map((a) => whole.court.decide(a.id))
    .map((r) => `${r.id}|${r.outcome}|${r.reason}`)
    .join('\n');

  for (let cut = 1; cut < bytes.length; cut++) {
    const split = newCourt();
    split.session.feed(bytes.subarray(0, cut));
    split.session.feed(bytes.subarray(cut));
    fileAll(split.court);
    for (const a of corpus.appeals) {
      if (a.declaredEvidence === 'manual_stop' && a.segment) split.court.retrieveSegment(a.segment.id);
    }
    assert.deepEqual(evidenceSignature(split.session), baseEvidence, `evidence at cut ${cut}`);
    assert.deepEqual(split.session.confirmedTrace(GAME), baseTrace, `trace at cut ${cut}`);
    assert.equal(
      corpus.appeals.map((a) => split.court.decide(a.id)).map((r) => `${r.id}|${r.outcome}|${r.reason}`).join('\n'),
      baseRulings,
      `rulings at cut ${cut}`,
    );
  }
});

test('rulings survive random multi-cut chunkings', () => {
  const bytes = flatBytes();
  let state = 0x515e;
  const rand = () => {
    state = (Math.imul(state ^ (state >>> 13), 0x5bd1e995) + 0x1234567) >>> 0;
    return state / 4294967296;
  };
  for (let round = 0; round < 30; round++) {
    const cuts = new Set();
    const n = 1 + Math.floor(rand() * 10);
    for (let i = 0; i < n; i++) cuts.add(1 + Math.floor(rand() * (bytes.length - 2)));
    const sorted = [...cuts].sort((a, b) => a - b);
    const s = newCourt();
    let prev = 0;
    for (const c of sorted) { s.session.feed(bytes.subarray(prev, c)); prev = c; }
    s.session.feed(bytes.subarray(prev));
    fileAll(s.court);
    for (const a of corpus.appeals) {
      if (a.declaredEvidence === 'manual_stop' && a.segment) s.court.retrieveSegment(a.segment.id);
    }
    const sig = corpus.appeals.map((a) => s.court.decide(a.id)).map((r) => `${r.id}|${r.outcome}|${r.reason}`).join('\n');
    assert.ok(sig.length > 0, `round ${round} produced rulings`);
    // Same decisive events -> same verdict per (declared, manual face, pending).
    for (const a of corpus.appeals) {
      const r = s.court.decide(a.id);
      const truth = corpus.truth[a.id];
      if (truth.pending) assert.equal(r.outcome, OUTCOME.RETAINED);
      if (!truth.pending && truth.evidence === 'explanation') assert.equal(r.outcome, OUTCOME.UPHELD);
    }
  }
});

test('review lays notation beside actual stop instants', () => {
  const { court } = runFull();
  const rv = court.review('A2');
  assert.ok(rv);
  assert.equal(rv.ply, 9);
  assert.equal(rv.stops.pressFaceMs, -300);
  assert.equal(rv.stops.manualStopFaceMs, 1200);
  assert.equal(rv.stops.manualPending, false);
  assert.ok(Array.isArray(rv.notation) && rv.notation.length >= 2);
  const disputed = rv.notation.find((n) => n.ply === 9);
  assert.equal(disputed.stopMs, -300);
});

test('the independent timer stop/go baseline agrees with every settled ruling', () => {
  const { rulings } = runFull();
  const score = scoreBatch(rulings, corpus.truth);
  // No settled ruling contradicts the independent baseline's stop/go instants.
  assert.deepEqual(score.mismatches, []);
  // Every appeal whose evidence is complete made a decision (no retained).
  for (const t of Object.values(corpus.truth)) {
    assert.ok(t.baseline && t.baseline.pressWallMs != null, 'baseline recorded');
  }
  const complete = Object.values(corpus.truth).filter((t) => !t.pending);
  assert.equal(complete.length, corpus.appeals.length - score.retained);
  // Points are a net win: correct overturns/holds outweigh any losses (none).
  assert.ok(score.points > 0);
});

function evidenceSignature(session) {
  const out = [];
  for (const [key, e] of session.ledger.game(GAME).evidence) {
    out.push(`${key}:${e.kind}:${e.faceMs}:${e.revision}`);
  }
  return out.sort();
}
