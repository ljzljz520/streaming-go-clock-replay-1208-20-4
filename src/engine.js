// Clock ledger and the two read models.
//
// Readings are absolute clock faces, never deltas. A move is located by
// (player, seq) -> ply, never by arrival order or timestamp, so two sides
// pressing in the same wall-clock second stay distinct and re-applying a
// late slice or a correction cannot double-charge a clock.
//
// Per move a player has two readings:
//   resume  face when that player's clock started for the move
//   stop    face when that player pressed
// used = resume - stop. The increment is credited to the mover at their own
// press; it is attributed by ply, so it cannot land on the other side.

import { KIND, PLAYERS, KIND_NAME, eventKey } from './frames.js';

export function playerOfPly(ply) {
  return ply & 1 ? 0 : 1;
}

export function seqOfPly(ply) {
  return Math.ceil(ply / 2);
}

export function plyOf(player, seq) {
  return player === 0 ? seq * 2 - 1 : seq * 2;
}

const SEC_PREC = 'sec';
const MS_PREC = 'ms';

function worsePrecision(a, b) {
  if (!a) return b || MS_PREC;
  if (!b) return a;
  return a === SEC_PREC || b === SEC_PREC ? SEC_PREC : MS_PREC;
}

function newPlayer(index) {
  return {
    index,
    color: PLAYERS[index],
    startMs: null,
    startPrecision: MS_PREC,
    startCorrected: false,
    rows: new Map(),
    lastStop: { seq: 0, ms: null, precision: MS_PREC },
  };
}

function newRow(playerIndex, seq) {
  return {
    player: playerIndex,
    color: PLAYERS[playerIndex],
    seq,
    ply: plyOf(playerIndex, seq),
    resumeMs: null,
    resumePrecision: null,
    stopMs: null,
    stopPrecision: null,
    rawStopMs: null,
    rawStopPrecision: null,
    hasResume: false,
    hasStop: false,
    corrected: false,
    revision: 0,
    correctedRevision: 0,
  };
}

function newGame(id, config) {
  return {
    id,
    initialMs: config.initialMs,
    increment: config.increment,
    players: [newPlayer(0), newPlayer(1)],
    // Evidence channel: active manual stops and after-the-fact notes. These
    // are keyed by (game, player, seq, kind) but never touch move rows or
    // clock faces, so they cannot double-charge a move.
    evidence: new Map(),
  };
}

export class Ledger {
  constructor({ initialMs = 0, incrementMs = 0, increment = [incrementMs, incrementMs] } = {}) {
    this.config = { initialMs, increment: Array.isArray(increment) ? increment.slice(0, 2) : [increment, increment] };
    this.games = new Map();
  }

  game(id) {
    let g = this.games.get(id);
    if (!g) {
      g = newGame(id, this.config);
      this.games.set(id, g);
    }
    return g;
  }

  incFor(playerIndex) {
    return this.config.increment[playerIndex] || 0;
  }

  // Applies one assembled event. Returns a descriptor, or null when the
  // event is stale (a lower revision than one already applied).
  apply(e) {
    const g = this.game(e.game);
    const p = g.players[e.player];
    const key = eventKey(e.game, e.player, e.seq, e.kind);
    const seen = p.seen || (p.seen = new Map());
    const prev = seen.get(key);
    if (prev != null && (e.revision || 1) <= prev) return null;
    seen.set(key, e.revision || 1);

    if (e.kind === KIND.MANUAL_STOP || e.kind === KIND.EXPLAIN) {
      return this.#applyEvidence(g, p, e);
    }
    if (e.kind === KIND.CORRECT) return this.#applyCorrect(g, p, e);

    const row = this.#row(p, e.seq);
    if (e.kind === KIND.START) {
      if (e.seq !== 0) return this.#describe(g, p, row, e);
      if (e.readingMs === p.startMs && e.precision === p.startPrecision && p.startCorrected) {
        return this.#describe(g, p, row, e);
      }
      p.startMs = e.readingMs;
      p.startPrecision = e.precision;
      return this.#describe(g, p, null, e);
    }

    if (e.kind === KIND.RESUME) {
      row.resumeMs = e.readingMs;
      row.resumePrecision = e.precision;
      row.hasResume = true;
      row.revision = Math.max(row.revision, e.revision || 1);
      return this.#describe(g, p, row, e);
    }

    if (e.kind === KIND.STOP) {
      if (!row.corrected) {
        row.stopMs = e.readingMs;
        row.stopPrecision = e.precision;
      }
      if (!row.corrected || row.rawStopMs == null) {
        row.rawStopMs = e.readingMs;
        row.rawStopPrecision = e.precision;
      }
      row.hasStop = true;
      row.revision = Math.max(row.revision, e.revision || 1);
      if (row.seq > p.lastStop.seq || (row.seq === p.lastStop.seq && !row.corrected)) {
        p.lastStop = {
          seq: row.seq,
          ms: row.stopMs,
          precision: row.stopPrecision,
          ply: row.ply,
        };
      }
      return this.#describe(g, p, row, e);
    }

    return null;
  }

  // Evidence events are archived on the game, never on a move row. An active
  // stop's face is the clock reading at the instant the halt took effect;
  // a note carries only the fact that it was written down. Neither deducts
  // time, so a late or duplicate revision cannot double-charge a clock.
  #applyEvidence(g, p, e) {
    const key = eventKey(e.game, e.player, e.seq, e.kind);
    const prev = g.evidence.get(key);
    g.evidence.set(key, {
      game: e.game,
      player: e.player,
      seq: e.seq,
      kind: e.kind,
      faceMs: e.readingMs,
      wallMs: e.timestampMs,
      firstSeenMs: e.firstSeenMs,
      revision: e.revision || 1,
    });
    return {
      game: g.id,
      player: p.color,
      playerIndex: p.index,
      seq: e.seq,
      ply: plyOf(p.index, e.seq),
      kind: KIND_NAME[e.kind],
      valueMs: e.readingMs,
      precision: e.precision,
      revision: e.revision || 1,
      row: null,
      evidence: true,
      replaced: prev || null,
    };
  }

  evidenceFor(gameId, playerIndex, seq, kind) {
    const g = this.game(gameId);
    return g.evidence.get(eventKey(gameId, playerIndex, seq, kind)) || null;
  }

  #applyCorrect(g, p, e) {
    if (e.seq === 0) {
      p.startMs = e.readingMs;
      p.startPrecision = MS_PREC;
      p.startCorrected = true;
      return this.#describe(g, p, null, e);
    }
    const row = this.#row(p, e.seq);
    row.stopMs = e.readingMs;
    row.stopPrecision = MS_PREC;
    row.hasStop = true;
    row.corrected = true;
    row.correctedRevision = Math.max(row.correctedRevision, e.revision || 1);
    if (row.seq >= p.lastStop.seq) {
      p.lastStop = { seq: row.seq, ms: row.stopMs, precision: MS_PREC, ply: row.ply };
    }
    return this.#describe(g, p, row, e);
  }

  #row(p, seq) {
    let row = p.rows.get(seq);
    if (!row) {
      row = newRow(p.index, seq);
      p.rows.set(seq, row);
    }
    return row;
  }

  #describe(g, p, row, e) {
    return {
      game: g.id,
      player: p.color,
      playerIndex: p.index,
      seq: e.seq,
      ply: e.kind === KIND.START ? 0 : plyOf(p.index, e.seq),
      kind: KIND_NAME[e.kind],
      valueMs: e.readingMs,
      precision: e.precision,
      revision: e.revision || 1,
      row,
    };
  }

  // Face for one player with no move at or after `beforePly`.
  faceAt(gameId, playerIndex, beforePly) {
    const p = this.game(gameId).players[playerIndex];
    return this.#faceAtPlayer(p, beforePly);
  }

  #faceAtPlayer(p, beforePly) {
    let best = null;
    for (const row of p.rows.values()) {
      if (row.ply >= beforePly) continue;
      if (!best || row.ply > best.ply) best = row;
    }
    if (best) {
      if (best.hasStop) {
        return {
          ms: best.stopMs + this.incFor(p.index),
          baseMs: best.stopMs,
          precision: best.stopPrecision,
          source: 'stop',
          ply: best.ply,
          corrected: best.corrected,
        };
      }
      if (best.hasResume) {
        return {
          ms: best.resumeMs,
          baseMs: best.resumeMs,
          precision: best.resumePrecision,
          source: 'resume',
          ply: best.ply,
          corrected: false,
        };
      }
    }
    if (p.startMs != null) {
      return {
        ms: p.startMs,
        baseMs: p.startMs,
        precision: p.startPrecision,
        source: 'start',
        ply: 0,
        corrected: p.startCorrected,
      };
    }
    return null;
  }

  currentFaces(gameId) {
    const g = this.game(gameId);
    return {
      white: this.#faceAtPlayer(g.players[0], Infinity),
      black: this.#faceAtPlayer(g.players[1], Infinity),
    };
  }

  // Both clock faces immediately before and after the handover at `ply`.
  // `after` is the checkpoint "before the next move starts": the mover has
  // been credited the increment, the opponent's face is the absolute reading
  // it will start its next move on.
  handover(gameId, ply) {
    const g = this.game(gameId);
    const m = playerOfPly(ply);
    const o = 1 - m;
    const seq = seqOfPly(ply);
    const row = g.players[m].rows.get(seq);
    if (!row || !row.hasStop) return null;

    // The opponent starts its next move on an absolute resume reading. Prefer
    // that reading over a face derived from its previous press, so a later
    // correction to the mover's stop cannot leak into the opponent's clock.
    const oppSeq = seqOfPly(ply + 1);
    const oppNext = g.players[o].rows.get(oppSeq);
    let opp;
    if (oppNext && oppNext.hasResume) {
      opp = { ms: oppNext.resumeMs, precision: oppNext.resumePrecision, source: 'resume', ply: ply + 1 };
    } else {
      opp = this.#faceAtPlayer(g.players[o], ply);
    }
    if (!opp) return null;
    const inc = this.incFor(m);
    const mover = PLAYERS[m];
    const other = PLAYERS[o];
    const before = {};
    const after = {};
    before[mover] = row.stopMs;
    before[other] = opp.ms;
    after[mover] = row.stopMs + inc;
    after[other] = opp.ms;
    const usedMs = row.hasResume ? row.resumeMs - row.stopMs : null;
    return {
      ply,
      mover,
      seq,
      moveNo: Math.ceil(ply / 2),
      before,
      after,
      usedMs,
      incMs: inc,
      resumeMs: row.resumeMs,
      stopMs: row.stopMs,
      rawStopMs: row.rawStopMs,
      precision: worsePrecision(
        worsePrecision(row.resumePrecision, row.stopPrecision),
        opp.precision,
      ),
      stopPrecision: row.stopPrecision,
      corrected: row.corrected,
      otherPrecision: opp.precision,
      nextResumeMs: oppNext && oppNext.hasResume ? oppNext.resumeMs : null,
      nextResumeMatches: oppNext && oppNext.hasResume ? Math.abs(oppNext.resumeMs - opp.ms) <= 10 : null,
    };
  }

  // Amount actually added to a player's face between their previous press
  // and this move's resume. Pairing is by (player, seq), never by time.
  creditedIncrement(gameId, playerIndex, seq) {
    const p = this.game(gameId).players[playerIndex];
    const row = p.rows.get(seq);
    if (!row || !row.hasResume) return null;
    let base;
    let basePrecision;
    if (seq > 1) {
      const prev = p.rows.get(seq - 1);
      if (!prev || !prev.hasStop) return null;
      base = prev.stopMs;
      basePrecision = prev.stopPrecision;
    } else {
      if (p.startMs == null) return null;
      base = p.startMs;
      basePrecision = p.startPrecision;
    }
    return {
      ms: row.resumeMs - base,
      precision: worsePrecision(basePrecision, row.resumePrecision),
      exact: basePrecision === MS_PREC && row.resumePrecision === MS_PREC,
      side: p.color,
    };
  }

  confirmedRows(gameId) {
    const g = this.game(gameId);
    const rows = [];
    for (const p of g.players) {
      for (const row of p.rows.values()) {
        if (row.hasResume && row.hasStop) rows.push(row);
      }
    }
    rows.sort((a, b) => a.ply - b.ply);
    return rows;
  }

  // Append-only replay view: one row per confirmed ply. Revisions update
  // the existing row; nothing is subtracted twice.
  replayState(gameId = 1) {
    const rows = this.confirmedRows(gameId).map((row) => {
      const seq = row.seq;
      const prev = seq > 1 ? this.game(gameId).players[row.player].rows.get(seq - 1) : null;
      const base = seq > 1 ? (prev && prev.hasStop ? prev.stopMs : null) : this.game(gameId).players[row.player].startMs;
      const basePrecision = seq > 1 ? (prev && prev.hasStop ? prev.stopPrecision : null) : this.game(gameId).players[row.player].startPrecision;
      const credited =
        base == null
          ? null
          : {
              ms: row.resumeMs - base,
              precision: worsePrecision(basePrecision, row.resumePrecision),
              exact: basePrecision === MS_PREC && row.resumePrecision === MS_PREC,
              side: row.color,
            };
      return {
        ply: row.ply,
        moveNo: Math.ceil(row.ply / 2),
        color: row.color,
        seq,
        resumeMs: row.resumeMs,
        stopMs: row.stopMs,
        rawStopMs: row.rawStopMs,
        usedMs: row.resumeMs - row.stopMs,
        incMs: this.incFor(row.player),
        credited,
        precision: worsePrecision(row.resumePrecision, row.stopPrecision),
        stopPrecision: row.stopPrecision,
        corrected: row.corrected,
        revision: row.revision + row.correctedRevision,
      };
    });
    const last = rows.length ? rows[rows.length - 1] : null;
    return {
      confirmedThroughPly: last ? last.ply : 0,
      moveCount: rows.length,
      rows,
      clocks: this.currentFaces(gameId),
      last: last ? { ...last, handover: this.handover(gameId, last.ply) } : null,
    };
  }

  // Director view: same absolute readings plus coarser precision flags and
  // any still-partial slices. It is readable immediately; nothing here
  // waits for the whole scene to settle.
  directorState(gameId = 1, pending = []) {
    const replay = this.replayState(gameId);
    const last = replay.rows.length ? replay.rows[replay.rows.length - 1] : null;
    const inc = last ? last.credited : null;
    const pendingByPlayer = { white: [], black: [] };
    for (const s of pending) {
      pendingByPlayer[PLAYERS[s.player]].push({
        player: PLAYERS[s.player],
        seq: s.seq,
        kind: KIND_NAME[s.kind],
        have: s.haveMask,
        total: s.totalMask,
        seconds: s.seconds,
        millis: s.millis,
        correction: s.correction,
        partial: true,
      });
    }
    return {
      confirmedThroughPly: replay.confirmedThroughPly,
      clocks: replay.clocks,
      latest: replay.last,
      increment: inc
        ? { side: inc.side, ms: inc.ms, exact: inc.exact, precision: inc.precision }
        : { side: null, ms: null, exact: false, precision: null },
      pending: pendingByPlayer,
      pendingCount: pending.length,
    };
  }
}

export class ReplaySession {
  constructor({ ledger, assembler, gameId = 1 } = {}) {
    if (!ledger || !assembler) throw new Error('ReplaySession needs ledger and assembler');
    this.ledger = ledger;
    this.assembler = assembler;
    this.gameId = gameId;
    this.confirmedEvents = [];
    this.batches = [];
    this.listeners = new Set();
  }

  feed(chunk) {
    const events = this.assembler.push(chunk);
    return this.ingest(events);
  }

  feedFrames(frames) {
    return this.ingest(this.assembler.ingestFrames(frames));
  }

  ingest(events) {
    const applied = [];
    for (const e of events) {
      const d = this.ledger.apply(e);
      if (!d) continue;
      this.confirmedEvents.push(d);
      applied.push(d);
    }
    if (applied.length) {
      this.batches.push(applied);
      for (const fn of this.listeners) fn(applied);
    }
    return applied;
  }

  onBatch(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  pendingSlices() {
    const out = [];
    for (const [id] of this.ledger.games) {
      for (let i = 0; i < 2; i++) out.push(...this.assembler.partialsForPlayer(id, i));
    }
    return out;
  }

  replay(gameId = this.gameId) {
    return this.ledger.replayState(gameId);
  }

  director(gameId = this.gameId) {
    return this.ledger.directorState(gameId, this.pendingSlices());
  }

  // Wire-level confirmation trace, ordered for comparison with a one-shot
  // decode. Revisions are separate entries so late slices are visible.
  confirmedTrace(gameId = this.gameId) {
    return this.confirmedEvents
      .filter((d) => d.game === gameId)
      .map((d) => ({
        ply: d.ply,
        player: d.player,
        seq: d.seq,
        kind: d.kind,
        valueMs: d.valueMs,
        precision: d.precision,
        revision: d.revision,
      }));
  }
}
