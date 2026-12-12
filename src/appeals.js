// Timeout appeal court.
//
// A player disputes one move ("the clock had already been stopped before the
// line") by selecting that ply and attaching an on-site clock photo. The
// arbiter lays the notation stream beside the actual stop instants and
// decides. Original penalties and appeal rulings are kept in two separate,
// append-only archives so an old penalty can still be looked up by number.
//
// Evidence authority
// ------------------
// Two kinds of event travel on the same byte stream as the clock readings:
//   MANUAL_STOP  an active clock-halt command. It carries the clock face at
//                the instant the halt took effect. This is the only evidence
//                that can prove a stop happened before the line, even when
//                its confirmation packet arrives late.
//   EXPLAIN      a note written down after the fact. It never moves a clock
//                and can never overturn a ruling on its own.
//
// Every disputed press looks like a timeout from the first fragment: its
// stop face is at or below the line. So the press reading alone can never
// distinguish the cases. The decision rules (the calls the brief left open):
//
//   * evidence incomplete -> RETAIN the old penalty. Never decide on a
//     partial slice, an absent active-stop record, or a raw clock segment
//     that has not been retrieved yet.
//   * complete MANUAL_STOP with face > 0 (the clock still had time left when
//     the halt took effect) -> OVERTURN: the stop happened before the line.
//   * complete MANUAL_STOP with face <= 0 (halt landed at/after the line)
//     -> UPHOLD the timeout.
//   * note-only -> UPHOLD: the on-site clock ran to the line, and a written
//     note carries no timing authority to undo it.
//
// Retrieval priority for a batch that can only afford one raw clock segment:
// rank appeals that declare an authoritative active stop above note-only
// appeals, then by disputed ply, then by appeal id. A note-only appeal can
// only ever be upheld, so spending the scarce segment there cannot change a
// ruling; an active-stop appeal can flip to overturn and is pulled first.
// Fragments that merely look identical (both photos show timeout) must not
// force a first-come order.

import { KIND } from './frames.js';
import { playerOfPly, seqOfPly } from './engine.js';

export const OUTCOME = {
  OVERTURNED: 'overturned',
  UPHELD: 'upheld',
  RETAINED: 'retained',
};

export const OUTCOME_LABEL = {
  overturned: '改判 · 停钟在越线前',
  upheld: '维持原判 · 越线后停钟',
  retained: '保留旧裁决 · 证据不全',
};

const MANUAL = KIND.MANUAL_STOP;
const EXPLAIN = KIND.EXPLAIN;

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const key of Object.keys(obj)) deepFreeze(obj[key]);
  }
  return obj;
}

function fingerprint(parts) {
  // FNV-1a over a canonical string: same decisive evidence -> same ruling id.
  let h = 0x811c9dc5;
  for (let i = 0; i < parts.length; i++) {
    h ^= parts.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export class AppealCourt {
  constructor(session, { gameId = 1, timeoutFaceMs = 0 } = {}) {
    if (!session || !session.ledger || !session.assembler) {
      throw new Error('AppealCourt needs a ReplaySession');
    }
    this.session = session;
    this.ledger = session.ledger;
    this.assembler = session.assembler;
    this.gameId = gameId;
    this.timeoutFaceMs = timeoutFaceMs;
    // Two separate, append-only archives.
    this.penalties = new Map();
    this.rulings = new Map();
    this.appeals = new Map();
    // Raw clock segments retrieved so far, by segment id.
    this.retrieved = new Set();
  }

  // --- Archives ---------------------------------------------------------

  filePenalty(penalty) {
    if (this.penalties.has(penalty.id)) {
      throw new Error(`penalty ${penalty.id} already filed`);
    }
    this.penalties.set(penalty.id, deepFreeze({ ...penalty, archive: 'penalty' }));
    return this.penalty(penalty.id);
  }

  fileAppeal(appeal) {
    if (this.appeals.has(appeal.id)) {
      throw new Error(`appeal ${appeal.id} already filed`);
    }
    if (!this.penalties.has(appeal.penaltyId)) {
      throw new Error(`appeal ${appeal.id} references unknown penalty ${appeal.penaltyId}`);
    }
    this.appeals.set(appeal.id, deepFreeze({ ...appeal }));
    return this.appeals.get(appeal.id);
  }

  // Look a previously-issued penalty back up by its number. Penalties are
  // immutable: appeals never edit the original record.
  penalty(id) {
    return this.penalties.get(id) || null;
  }

  ruling(id) {
    return this.rulings.get(id) || null;
  }

  appeal(id) {
    return this.appeals.get(id) || null;
  }

  // Mark a raw clock segment as retrieved before supplementing the evidence.
  retrieveSegment(segmentId) {
    this.retrieved.add(segmentId);
    return this;
  }

  // Everything the arbiter needs to review one dispute: notation rows for
  // the surrounding plies laid beside the actual stop instants.
  review(appealId) {
    const a = this.appeals.get(appealId);
    if (!a) return null;
    const game = this.#appealGame(a);
    const playerIndex = playerOfPly(a.ply);
    const seq = seqOfPly(a.ply);
    const row = this.#row(game, playerIndex, seq);
    const manual = this.ledger.evidenceFor(game, playerIndex, seq, MANUAL);
    const note = this.ledger.evidenceFor(game, playerIndex, seq, EXPLAIN);

    const notation = [];
    for (const ply of [a.ply - 1, a.ply, a.ply + 1]) {
      if (ply < 1) continue;
      const pi = playerOfPly(ply);
      const sq = seqOfPly(ply);
      const r = this.#row(game, pi, sq);
      if (!r) continue;
      notation.push({
        ply,
        color: r.color,
        seq: sq,
        resumeMs: r.hasResume ? r.resumeMs : null,
        stopMs: r.hasStop ? r.stopMs : null,
        corrected: r.corrected,
      });
    }

    return {
      appealId,
      penalty: this.penalty(a.penaltyId),
      ply: a.ply,
      color: row ? row.color : (playerIndex === 0 ? 'white' : 'black'),
      notation,
      stops: {
        pressFaceMs: row && row.hasStop ? row.stopMs : null,
        manualStopFaceMs: manual ? manual.faceMs : null,
        manualStopWallMs: manual ? manual.wallMs : null,
        noteWallMs: note ? note.wallMs : null,
        manualPending: !!this.assembler.partial(game, playerIndex, seq, MANUAL),
        notePending: !!this.assembler.partial(game, playerIndex, seq, EXPLAIN),
        segmentRetrieved: !a.segment || this.retrieved.has(a.segment.id),
      },
      photos: a.photos || [],
      declaredEvidence: a.declaredEvidence || 'explanation',
      retrievedSegment: a.segment ? a.segment.id : null,
    };
  }

  // --- Adjudication -----------------------------------------------------

  // Pure with respect to the current evidence set: same events and same
  // retrieval state -> same ruling (same id, outcome, basis). Nothing here
  // reads wall-clock time or arrival order, so replaying the same byte
  // stream reproduces every ruling exactly.
  decide(appealId) {
    const a = this.appeals.get(appealId);
    if (!a) throw new Error(`unknown appeal ${appealId}`);
    const penalty = this.penalty(a.penaltyId);
    const game = this.#appealGame(a);
    const playerIndex = playerOfPly(a.ply);
    const seq = seqOfPly(a.ply);
    const row = this.#row(game, playerIndex, seq);
    const manual = this.ledger.evidenceFor(game, playerIndex, seq, MANUAL);
    const note = this.ledger.evidenceFor(game, playerIndex, seq, EXPLAIN);
    const manualPending = !!this.assembler.partial(game, playerIndex, seq, MANUAL);
    const notePending = !!this.assembler.partial(game, playerIndex, seq, EXPLAIN);
    const declared = a.declaredEvidence || 'explanation';
    const segmentRetrieved = !a.segment || this.retrieved.has(a.segment.id);

    const basis = {
      declaredEvidence: declared,
      pressFaceMs: row && row.hasStop ? row.stopMs : null,
      manualStopFaceMs: manual ? manual.faceMs : null,
      manualStopRevision: manual ? manual.revision : null,
      notePresent: !!note,
      manualPending,
      notePending,
      segmentRetrieved,
      retrievedSegment: a.segment ? a.segment.id : null,
    };

    let outcome;
    let reason;
    if (manualPending || notePending) {
      // Some declared slice has not arrived. Never decide on a partial slice.
      outcome = OUTCOME.RETAINED;
      reason = 'evidence_incomplete';
    } else if (declared === 'manual_stop' && a.segment && !segmentRetrieved) {
      // An active-stop claim needs the raw clock road to confirm the instant
      // the halt took effect. Until it is pulled, hold the old penalty. A
      // note-only appeal does not need it: a note has no timing authority.
      outcome = OUTCOME.RETAINED;
      reason = 'segment_not_retrieved';
    } else if (declared === 'manual_stop') {
      if (!manual) {
        // Claims an active stop, but no complete one is on the stream.
        outcome = OUTCOME.RETAINED;
        reason = 'active_stop_missing';
      } else if (manual.faceMs > this.timeoutFaceMs) {
        outcome = OUTCOME.OVERTURNED;
        reason = 'stopped_before_line';
      } else {
        outcome = OUTCOME.UPHELD;
        reason = 'stopped_at_or_after_line';
      }
    } else {
      // Note-only: the on-site clock ran to the line; a note cannot undo it.
      if (basis.pressFaceMs == null) {
        outcome = OUTCOME.RETAINED;
        reason = 'press_face_missing';
      } else {
        outcome = OUTCOME.UPHELD;
        reason = 'clock_ran_past_line';
      }
    }

    const state = fingerprint(JSON.stringify([
      declared, basis.pressFaceMs, basis.manualStopFaceMs,
      basis.manualPending, basis.notePending, basis.notePresent,
      basis.segmentRetrieved, outcome, reason,
    ]));
    return {
      id: `R:${appealId}:${state}`,
      archive: 'ruling',
      appealId,
      penaltyId: a.penaltyId,
      game,
      ply: a.ply,
      outcome,
      reason,
      label: OUTCOME_LABEL[outcome],
      basis,
    };
  }

  // Append a ruling to the separate rulings archive. Idempotent: the same
  // evidence produces the same ruling id, so recording twice is a no-op.
  // Later supplementation produces a different fingerprint and appends a
  // new decision without touching the original penalty.
  record(ruling) {
    const existing = this.rulings.get(ruling.id);
    if (existing) return existing;
    const frozen = deepFreeze({ ...ruling });
    this.rulings.set(frozen.id, frozen);
    return frozen;
  }

  decideAndRecord(appealId) {
    return this.record(this.decide(appealId));
  }

  // Full trail for a penalty: the original penalty plus every ruling issued
  // against it, in stable id order.
  history(penaltyId) {
    const penalty = this.penalty(penaltyId);
    if (!penalty) return null;
    const rulings = [...this.rulings.values()]
      .filter((r) => r.penaltyId === penaltyId)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { penalty, rulings };
  }

  #appealGame(a) {
    return a.game ?? this.penalty(a.penaltyId)?.game ?? this.gameId;
  }

  #row(game, playerIndex, seq) {
    return this.ledger.game(game).players[playerIndex].rows.get(seq) || null;
  }
}

// --- Batch retrieval policy ---------------------------------------------

// Order the raw clock segments a batch should pull. This is the call we were
// asked to make: authoritative active-stop appeals first (they can change a
// ruling), then earliest ply, then appeal id. A note-only appeal never jumps
// ahead just because its ply number is smaller.
export function planRetrieval(batch) {
  const ranked = batch.map((a) => ({
    appealId: a.id,
    segment: a.segment || null,
    class: a.declaredEvidence === 'manual_stop' ? 0 : 1,
    ply: a.ply,
  }));
  ranked.sort((x, y) => (
    x.class - y.class
    || x.ply - y.ply
    || (x.appealId < y.appealId ? -1 : x.appealId > y.appealId ? 1 : 0)
  ));
  return ranked;
}

export function pickFirstSegment(batch) {
  const plan = planRetrieval(batch);
  return plan.length ? plan[0] : null;
}

// Settle a batch's team points against an independent timer's stop/go
// baseline (`groundTruth`), not against this court's own classifier.
//   overturned and truly before line  -> earns the stake
//   upheld and truly at/after line    -> earns a plain point
//   a ruling that contradicts truth   -> loses the stake
//   retained (evidence still missing) -> settles nothing yet (0)
export function scoreBatch(rulings, groundTruth) {
  const out = { overturned: 0, upheld: 0, retained: 0, points: 0, mismatches: [] };
  for (const r of rulings) {
    if (r.outcome === OUTCOME.OVERTURNED) out.overturned++;
    else if (r.outcome === OUTCOME.UPHELD) out.upheld++;
    else out.retained++;
    const truth = groundTruth[r.appealId];
    if (!truth) continue;
    const stake = truth.stakePoints || 0;
    if (r.outcome === OUTCOME.RETAINED) continue;
    const expectedOverturn = !!truth.stopBeforeLine;
    const gotOverturn = r.outcome === OUTCOME.OVERTURNED;
    if (expectedOverturn === gotOverturn) {
      out.points += gotOverturn ? stake : 1;
    } else {
      out.points -= stake;
      out.mismatches.push({ appealId: r.appealId, outcome: r.outcome, expectedOverturn });
    }
  }
  return out;
}

export { MANUAL as MANUAL_STOP_KIND, EXPLAIN as EXPLAIN_KIND };
