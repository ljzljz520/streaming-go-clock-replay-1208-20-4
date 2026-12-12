// Replay harness.
//
// baseline: one whole-byte-stream decode. Its per-ply confirmed set,
//           stop/resume events and handover clocks are the reference.
// gapReplay: replay the same bytes with every byte gap as a cut, then assert
//            the confirmed trace matches baseline ply-for-ply.
//
// A "gap" is any boundary inside or between frames, chosen either
// exhaustively or stochastically. The assembler must produce identical
// results regardless of where the cuts fall.

import fs from 'node:fs';
import { EventAssembler, FRAME_SIZE } from '../src/frames.js';
import { Ledger, ReplaySession } from '../src/engine.js';

export function loadScore(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function loadBytes(file) {
  return new Uint8Array(fs.readFileSync(file));
}

export function newSession(score) {
  const ledger = new Ledger({
    initialMs: score.meta.initialMs,
    incrementMs: score.meta.incrementMs,
  });
  const assembler = new EventAssembler();
  return new ReplaySession({ ledger, assembler });
}

export function runWhole(score, bytes) {
  const session = newSession(score);
  session.feed(bytes);
  return session;
}

function chunkAt(bytes, cuts) {
  const sorted = [...new Set(cuts)].sort((a, b) => a - b);
  const out = [];
  let prev = 0;
  for (const c of sorted) {
    if (c <= prev || c >= bytes.length) continue;
    out.push(bytes.subarray(prev, c));
    prev = c;
  }
  out.push(bytes.subarray(prev));
  return out.filter((c) => c.length > 0);
}

// One cut at every byte offset from 1..len-1, repeated with a negative and
// positive jitter of up to `jitter` bytes so cuts also land off-grid.
export function gapCuts(length, { step = 1, jitter = 0, seed = 1 } = {}) {
  const cuts = [];
  let state = seed >>> 0;
  const rand = () => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    return state / 4294967296;
  };
  for (let c = 1; c < length; c += step) {
    if (jitter > 0) {
      const j = Math.floor(rand() * (2 * jitter + 1)) - jitter;
      const cc = Math.min(length - 1, Math.max(1, c + j));
      cuts.push(cc);
    } else {
      cuts.push(c);
    }
  }
  return cuts;
}

export function runGaps(score, bytes, cuts) {
  const session = newSession(score);
  for (const chunk of chunkAt(bytes, cuts)) session.feed(chunk);
  return session;
}

// Exact, order-sensitive comparison of the confirmed trace. Two runs must
// agree on every ply's confirmed events and their values.
export function compareTraces(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i];
    const y = b[i];
    if (!x || !y) return { ok: false, at: i, reason: 'length mismatch', a: x, b: y };
    if (x.ply !== y.ply || x.player !== y.player || x.seq !== y.seq || x.kind !== y.kind) {
      return { ok: false, at: i, reason: 'identity mismatch', a: x, b: y };
    }
    if (x.valueMs !== y.valueMs || x.precision !== y.precision) {
      return { ok: false, at: i, reason: 'value mismatch', a: x, b: y };
    }
    if (x.revision !== y.revision) {
      return { ok: false, at: i, reason: 'revision mismatch', a: x, b: y };
    }
  }
  return { ok: true, count: n };
}

// Per-ply confirmed stop/resume events, in wire-confirmed order.
export function eventTrace(session, gameId = 1) {
  return session.confirmedTrace(gameId);
}

// Handover clocks for every confirmed ply, taken from the confirmed rows.
export function handovers(session, gameId = 1) {
  const state = session.replay(gameId);
  const out = [];
  for (const row of state.rows) {
    const h = session.ledger.handover(gameId, row.ply);
    out.push(h);
  }
  return out;
}

// Compares handover clocks against a referee table. Returns every
// discrepancy with its error so callers can enforce a tolerance.
export function checkHandovers(handoversList, referee, toleranceMs = 10) {
  const errors = [];
  let checked = 0;
  for (const h of handoversList) {
    if (!h) continue;
    const ref = referee[h.ply - 1];
    if (!ref) continue;
    checked++;
    for (const color of ['white', 'black']) {
      const got = h.after[color];
      const want = ref.nextStart[color];
      if (got == null || want == null) {
        errors.push({ ply: h.ply, color, got, want, delta: null, reason: 'missing' });
        continue;
      }
      const delta = Math.abs(got - want);
      if (delta > toleranceMs) {
        errors.push({ ply: h.ply, color, got, want, delta, reason: 'tolerance' });
      }
    }
  }
  return { checked, errors, ok: errors.length === 0 };
}

export function readFrame(index, bytes) {
  return bytes.subarray(index * FRAME_SIZE, (index + 1) * FRAME_SIZE);
}
