// Browser/Node-safe replay verification. No filesystem or process access.
// The byte-gap sweep is the acceptance check: decode once as the baseline,
// then replay with every byte gap as a cut and require an identical
// confirmed-event trace, ply by ply.

import { EventAssembler, FRAME_SIZE } from './frames.js';
import { Ledger, ReplaySession } from './engine.js';

export function newSession(score, gameId = 1) {
  const ledger = new Ledger({
    initialMs: score.meta.initialMs,
    incrementMs: score.meta.incrementMs,
  });
  return new ReplaySession({ ledger, assembler: new EventAssembler(), gameId });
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

export function runGaps(score, bytes, cuts) {
  const session = newSession(score);
  for (const chunk of chunkAt(bytes, cuts)) session.feed(chunk);
  return session;
}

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
      cuts.push(Math.min(length - 1, Math.max(1, c + j)));
    } else {
      cuts.push(c);
    }
  }
  return cuts;
}

export function eventTrace(session, gameId = session.gameId) {
  return session.confirmedTrace(gameId);
}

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
  }
  return { ok: true, count: n };
}

export function handovers(session, gameId = session.gameId) {
  const out = [];
  for (const row of session.replay(gameId).rows) {
    out.push(session.ledger.handover(gameId, row.ply));
  }
  return out;
}

export function checkHandovers(list, referee, toleranceMs = 10) {
  const errors = [];
  let checked = 0;
  for (const h of list) {
    if (!h) continue;
    const ref = referee[h.ply - 1];
    if (!ref) continue;
    for (const color of ['white', 'black']) {
      checked++;
      const got = h.after[color];
      const want = ref.nextStart[color];
      if (got == null || want == null) {
        errors.push({ ply: h.ply, color, got, want, delta: null, reason: 'missing' });
      } else if (Math.abs(got - want) > toleranceMs) {
        errors.push({ ply: h.ply, color, got, want, delta: Math.abs(got - want), reason: 'tolerance' });
      }
    }
  }
  return { checked, errors, ok: errors.length === 0 };
}

// Single-gap sweep: one replay per byte boundary. For large streams callers
// can raise `step`; the UI runs step=1.
export function sweepSingleGaps(score, bytes, { step = 1, onProgress } = {}) {
  const base = runWhole(score, bytes);
  const baseTrace = eventTrace(base);
  let compared = 0;
  for (let c = step; c < bytes.length; c += step) {
    const s = runGaps(score, bytes, [c]);
    const cmp = compareTraces(baseTrace, eventTrace(s));
    if (!cmp.ok) return { ok: false, cut: c, cmp, compared, baselineCount: baseTrace.length };
    compared++;
    if (onProgress && compared % 200 === 0) onProgress({ compared, total: Math.floor(bytes.length / step) });
  }
  return {
    ok: true,
    compared,
    baselineCount: baseTrace.length,
    bytes: bytes.length,
    frameCount: Math.floor(bytes.length / FRAME_SIZE),
  };
}

export { FRAME_SIZE };
