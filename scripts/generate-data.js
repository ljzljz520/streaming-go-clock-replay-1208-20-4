// Builds the sample score, the referee table, the byte stream and the
// recovery scene. Deterministic: same seed -> same bytes.
//
// Main score cases:
//   sameSecond  two sides press in the same wall-clock second; their stop
//               frames are delivered out of order with equal timestamps.
//   splitField  one timing value is forced through three separate slices
//               (seconds, milliseconds, latency correction); the clock must
//               not move until all three have arrived.
//
// Recovery scene: a short game whose readings first arrive as whole seconds
// only, then get millisecond refinement, then authoritative corrections.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';
import {
  encodeFrame, FRAME_SIZE, SEC, MILLIS, CORR,
  KIND, PLAYERS,
} from '../src/frames.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(here, '..', 'data');

const EPOCH = 1735689600000; // 2025-01-01T00:00:00Z, fixed for determinism
const INITIAL_MS = 300000;
const INCREMENT_MS = 3000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildMoves(seed, targetPlies) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const rng = mulberry32(seed + attempt * 7919);
    const chess = new Chess();
    const moves = [];
    let dead = false;
    for (let p = 1; p <= targetPlies; p++) {
      if (chess.isGameOver()) { dead = true; break; }
      const legal = chess.moves({ verbose: true });
      const mv = legal[Math.floor(rng() * legal.length)];
      chess.move(mv);
      moves.push({
        ply: p,
        moveNo: Math.ceil(p / 2),
        color: p % 2 === 1 ? 'white' : 'black',
        seq: Math.floor((p + 1) / 2),
        san: mv.san,
        uci: mv.from + mv.to + (mv.promotion || ''),
        from: mv.from,
        to: mv.to,
        fenAfter: chess.fen(),
      });
    }
    if (!dead && moves.length === targetPlies) {
      return { moves, startFen: new Chess().fen(), seed: seed + attempt * 7919 };
    }
  }
  throw new Error('could not build a long enough game');
}

function playerIndex(color) {
  return color === 'white' ? 0 : 1;
}

// Sequential clock model: each mover's face is fixed when their clock
// starts; the press value and the increment are both absolute readings.
function buildTimings(moves, { rng, sameSecond, splitPly }) {
  const n = moves.length;
  const think = new Array(n + 1).fill(0);
  const wallStart = new Array(n + 1).fill(0);
  const wallStop = new Array(n + 1).fill(0);
  let wall = 0;

  for (let p = 1; p <= n; p++) {
    let t;
    if (sameSecond.includes(p)) {
      if (p === sameSecond[0]) {
        // Land this press at offset 300 ms within a wall second so the
        // opponent's immediate reply stays in the same second.
        const delta = (300 - (wall % 1000) + 1000) % 1000;
        t = delta < 150 ? delta + 1000 : delta;
      } else {
        t = 380;
      }
    } else {
      t = 420 + Math.floor(rng() * 3300);
      if (rng() < 0.12) t = 120 + Math.floor(rng() * 260);
    }
    think[p] = t;
    wallStart[p] = wall;
    wallStop[p] = wall + t;
    wall = wallStop[p];
  }

  const face = [INITIAL_MS, INITIAL_MS];
  const readings = new Array(n + 1);
  for (let p = 1; p <= n; p++) {
    const idx = playerIndex(moves[p - 1].color);
    const resumeMs = face[idx];
    const stopMs = resumeMs - think[p];
    face[idx] = stopMs + INCREMENT_MS;
    readings[p] = {
      ply: p,
      color: moves[p - 1].color,
      seq: moves[p - 1].seq,
      resumeMs,
      stopMs,
      thinkMs: think[p],
      resumeWall: wallStart[p],
      stopWall: wallStop[p],
      resumePrecision: 'ms',
      stopPrecision: 'ms',
      correctedMs: null,
    };
  }
  return { readings, sameSecond, splitPly };
}

function singleFrame({ game, player, seq, kind, valueMs, timestampMs, totalMask = SEC | MILLIS }) {
  const sec = Math.floor(valueMs / 1000);
  const ms = valueMs - sec * 1000;
  return {
    game, player, seq, kind, totalMask, haveMask: SEC | MILLIS,
    seconds: sec, millis: ms, correction: 0, timestampMs,
  };
}

function startFrame(game, player, valueMs) {
  return singleFrame({ game, player, seq: 0, kind: KIND.START, valueMs, timestampMs: EPOCH, totalMask: SEC | MILLIS });
}

function splitSlices(frameBase) {
  const value = frameBase.seconds * 1000 + frameBase.millis;
  const sec = Math.floor(value / 1000);
  let rem = value - sec * 1000;
  let ms;
  let corr;
  if (rem <= 979) {
    ms = rem + 20;
    corr = -20;
  } else {
    ms = rem - 20;
    corr = 20;
  }
  const common = {
    game: frameBase.game,
    player: frameBase.player,
    seq: frameBase.seq,
    kind: KIND.STOP,
    totalMask: SEC | MILLIS | CORR,
    timestampMs: frameBase.timestampMs,
  };
  return [
    { ...common, haveMask: SEC, seconds: sec, millis: 0, correction: 0, slice: 'sec' },
    { ...common, haveMask: MILLIS, seconds: 0, millis: ms, correction: 0, slice: 'ms' },
    { ...common, haveMask: CORR, seconds: 0, millis: 0, correction: corr, slice: 'corr' },
  ];
}

function buildMainDeliveries(moves, timings) {
  const game = 1;
  const deliveries = [];
  let deliveryId = 0;
  const push = (frames, meta) => {
    deliveries.push({ id: deliveryId++, frames, ...meta });
  };

  push([startFrame(game, 0, INITIAL_MS), startFrame(game, 1, INITIAL_MS)], { label: '开局钟面', ply: 0 });
  const splitAt = [];
  for (let p = 1; p <= moves.length; p++) {
    const r = timings.readings[p];
    const idx = playerIndex(r.color);
    push(
      [singleFrame({ game, player: idx, seq: r.seq, kind: KIND.RESUME, valueMs: r.resumeMs, timestampMs: EPOCH + r.resumeWall })],
      { label: `第 ${p} 手续钟`, ply: p, event: 'resume' },
    );
    const stopFrame = singleFrame({
      game, player: idx, seq: r.seq, kind: KIND.STOP, valueMs: r.stopMs, timestampMs: EPOCH + r.stopWall,
    });
    if (p === timings.splitPly) {
      const slices = splitSlices(stopFrame);
      push([slices[0]], { label: `第 ${p} 手停钟·仅秒块`, ply: p, event: 'stop', slice: 'sec' });
      splitAt.push({ deliveryId: deliveryId, frames: slices.slice(1), ply: p });
    } else {
      push([stopFrame], { label: `第 ${p} 手停钟`, ply: p, event: 'stop' });
    }
  }

  // Deliver the missing slices after later traffic, so the clock genuinely
  // sits un-deducted for a while.
  for (const extra of splitAt) {
    const insertAt = Math.min(deliveries.length, extra.deliveryId + 3);
    deliveries.splice(insertAt, 0, {
      id: deliveryId++, frames: [extra.frames[0]], label: `第 ${extra.ply} 手停钟·毫秒块`, ply: extra.ply, event: 'stop', slice: 'ms',
    });
    const insertAt2 = Math.min(deliveries.length, insertAt + 3);
    deliveries.splice(insertAt2, 0, {
      id: deliveryId++, frames: [extra.frames[1]], label: `第 ${extra.ply} 手停钟·更正块`, ply: extra.ply, event: 'stop', slice: 'corr',
    });
  }

  // Same-second pair: equal timestamps and reversed delivery order.
  const [a, b] = timings.sameSecond;
  const da = deliveries.find((d) => d.event === 'stop' && d.ply === a);
  const db = deliveries.find((d) => d.event === 'stop' && d.ply === b);
  if (da && db) {
    for (const d of [da, db]) {
      for (const f of d.frames) f.timestampMs = Math.floor(f.timestampMs / 1000) * 1000;
      d.sameSecond = true;
    }
    const ia = deliveries.indexOf(da);
    const ib = deliveries.indexOf(db);
    deliveries[ia] = db;
    deliveries[ib] = da;
  }

  for (const d of deliveries) for (const f of d.frames) f.delivery = d.id;
  return deliveries;
}

function refereeFrom(readings, corrected = {}) {
  const n = readings.length - 1;
  const out = [];
  const face = [];
  for (let p = 1; p <= n; p++) {
    const r = readings[p];
    const idx = playerIndex(r.color);
    const other = 1 - idx;
    const stopMs = corrected[p] != null ? corrected[p] : r.stopMs;
    let otherFace;
    if (p + 1 <= n) {
      otherFace = readings[p + 1].resumeMs;
    } else {
      otherFace = p >= 2 ? readings[p - 1].stopMs + INCREMENT_MS : INITIAL_MS;
    }
    const atPress = { white: 0, black: 0 };
    atPress[r.color] = stopMs;
    atPress[PLAYERS[other]] = otherFace;
    const nextStart = { white: 0, black: 0 };
    nextStart[r.color] = stopMs + INCREMENT_MS;
    nextStart[PLAYERS[other]] = otherFace;
    out.push({
      ply: p,
      mover: r.color,
      usedMs: r.resumeMs - stopMs,
      incMs: INCREMENT_MS,
      atPress,
      nextStart,
      precision: 'ms',
      corrected: corrected[p] != null,
    });
  }
  return out;
}

function toFrameJson(f) {
  return {
    game: f.game,
    player: f.player,
    playerColor: PLAYERS[f.player],
    seq: f.seq,
    kind: f.kind,
    kindName: ['start', 'stop', 'resume', 'correct'][f.kind],
    totalMask: f.totalMask,
    haveMask: f.haveMask,
    seconds: f.seconds,
    millis: f.millis,
    correction: f.correction,
    timestampMs: f.timestampMs,
    delivery: f.delivery,
    slice: f.slice || null,
  };
}

function writeStream(file, deliveries) {
  const frames = deliveries.flatMap((d) => d.frames);
  const bytes = new Uint8Array(frames.length * FRAME_SIZE);
  frames.forEach((f, i) => bytes.set(encodeFrame(f), i * FRAME_SIZE));
  fs.writeFileSync(file, bytes);
  return frames.length;
}

// Recovery scene: coarse seconds, then ms refinement, then corrections.
// A correction is an authoritative face value for one stop. It also shifts
// that player's later readings, so the source's own resume readings stay
// consistent with the corrected chain (a correction is not a one-off patch
// that leaves later faces stranded).
function applyCorrections(timings, corrected) {
  const readings = timings.readings.map((r) => ({ ...r }));
  const abs = { ...corrected };
  for (let p = 1; p < readings.length; p++) {
    if (abs[p] == null) continue;
    const r = readings[p];
    const delta = abs[p] - r.stopMs;
    if (!delta) continue;
    r.stopMs = abs[p];
    for (let q = p + 1; q < readings.length; q++) {
      if (readings[q].color !== r.color) continue;
      readings[q].resumeMs += delta;
      readings[q].stopMs += delta;
    }
  }
  return readings;
}

function buildRecovery() {
  const { moves } = buildMoves(0x5eed, 30);
  const rng = mulberry32(0xbeef);
  const timings = buildTimings(moves, { rng, sameSecond: [15, 16], splitPly: -1 });
  const game = 2;
  const correctedRaw = {
    7: timings.readings[7].stopMs - 260,
    15: timings.readings[15].stopMs - 90,
    20: timings.readings[20].stopMs + 140,
  };
  const readings = applyCorrections(timings, correctedRaw);
  const corrected = {};
  for (const ply of Object.keys(correctedRaw)) corrected[ply] = readings[Number(ply)].stopMs;

  const steps = [];
  let id = 0;
  const add = (label, frames, meta = {}) => {
    steps.push({ id: id++, label, frames, ...meta });
  };
  const coarse = (f) => {
    const total = f.seconds * 1000 + f.millis;
    const sec = Math.floor(total / 1000);
    return { ...f, seconds: sec, millis: 0, totalMask: SEC, haveMask: SEC };
  };

  // One stop is delivered as three declared slices. It sits unconfirmed
  // until all three arrive, which is the scene the UI exercises. Put it on
  // the last ply so the replay view has a clean "confirmed through 29" and
  // the director is visibly waiting on this very move.
  const splitPly = moves.length;
  const splitRead = readings[splitPly];
  const splitIdx = playerIndex(splitRead.color);
  const splitSec = Math.floor(splitRead.stopMs / 1000);
  const splitRem = splitRead.stopMs - splitSec * 1000;
  const splitCorr = splitRem >= 7 ? 7 : -7;
  const splitMs = splitRem - splitCorr;

  // Phase 1: whole seconds only. Two stops in the same second therefore
  // arrive with identical integer faces. The split stop contributes only
  // its seconds slice and stays pending.
  add('开局：整秒钟面', [coarse(startFrame(game, 0, INITIAL_MS)), coarse(startFrame(game, 1, INITIAL_MS))], { phase: 1 });
  for (let p = 1; p <= moves.length; p++) {
    const r = readings[p];
    const idx = playerIndex(r.color);
    const resume = singleFrame({ game, player: idx, seq: r.seq, kind: KIND.RESUME, valueMs: r.resumeMs, timestampMs: EPOCH + r.resumeWall });
    const stop = singleFrame({ game, player: idx, seq: r.seq, kind: KIND.STOP, valueMs: r.stopMs, timestampMs: EPOCH + r.stopWall });
    if (p === splitPly) {
      add(`第 ${p} 手：整秒续钟`, [coarse(resume)], { phase: 1, ply: p });
      add(`第 ${p} 手：停钟只到秒块（声明三块）`, [{
        game, player: idx, seq: r.seq, kind: KIND.STOP,
        totalMask: SEC | MILLIS | CORR, haveMask: SEC,
        seconds: splitSec, millis: 0, correction: 0, timestampMs: EPOCH + r.stopWall,
      }], { phase: 1, ply: p, partial: true });
    } else {
      add(`第 ${p} 手：整秒续钟+停钟`, [coarse(resume), coarse(stop)], { phase: 1, ply: p });
    }
  }

  // Phase 2: millisecond refinement. Complete the split stop first, then
  // refine every carried-over reading to the millisecond.
  {
    const r = readings[splitPly];
    const idx = splitIdx;
    const resumeMs = ((r.resumeMs % 1000) + 1000) % 1000;
    add(`第 ${splitPly} 手续钟：补毫秒`, [
      { game, player: idx, seq: r.seq, kind: KIND.RESUME, totalMask: SEC | MILLIS, haveMask: MILLIS, seconds: 0, millis: resumeMs, correction: 0, timestampMs: EPOCH + r.resumeWall + 1 },
    ], { phase: 2, ply: splitPly });
    add(`第 ${splitPly} 手：补毫秒+更正块`, [
      { game, player: idx, seq: r.seq, kind: KIND.STOP, totalMask: SEC | MILLIS | CORR, haveMask: MILLIS, seconds: 0, millis: splitMs, correction: 0, timestampMs: EPOCH + r.stopWall + 1 },
      { game, player: idx, seq: r.seq, kind: KIND.STOP, totalMask: SEC | MILLIS | CORR, haveMask: CORR, seconds: 0, millis: 0, correction: splitCorr, timestampMs: EPOCH + r.stopWall + 2 },
    ], { phase: 2, ply: splitPly, completes: true });
  }
  for (let p = 1; p <= moves.length; p++) {
    if (p === splitPly) continue;
    const r = readings[p];
    const idx = playerIndex(r.color);
    const resumeMs = ((r.resumeMs % 1000) + 1000) % 1000;
    const stopMs = ((r.stopMs % 1000) + 1000) % 1000;
    add(`第 ${p} 手：补毫秒`, [
      { game, player: idx, seq: r.seq, kind: KIND.RESUME, totalMask: SEC | MILLIS, haveMask: MILLIS, seconds: 0, millis: resumeMs, correction: 0, timestampMs: EPOCH + r.resumeWall + 1 },
      { game, player: idx, seq: r.seq, kind: KIND.STOP, totalMask: SEC | MILLIS, haveMask: MILLIS, seconds: 0, millis: stopMs, correction: 0, timestampMs: EPOCH + r.stopWall + 1 },
    ], { phase: 2, ply: p });
  }

  // Phase 3: authoritative face corrections.
  const corrByPly = corrected;
  for (const [plyStr, value] of Object.entries(corrByPly)) {
    const p = Number(plyStr);
    const r = readings[p];
    const idx = playerIndex(r.color);
    add(`第 ${p} 手：更正钟面`, [
      { game, player: idx, seq: r.seq, kind: KIND.CORRECT, totalMask: CORR, haveMask: CORR, seconds: 0, millis: 0, correction: value, timestampMs: EPOCH + r.stopWall + 2 },
    ], { phase: 3, ply: p, correction: value });
  }

  const allFrames = steps.flatMap((s) => s.frames);
  return {
    moves,
    timings: { ...timings, readings },
    steps,
    corrected,
    game,
    allFrames,
    split: { ply: splitPly, seconds: splitSec, millis: splitMs, correction: splitCorr, valueMs: splitRead.stopMs },
  };
}

function main() {
  fs.mkdirSync(dataDir, { recursive: true });

  const { moves, startFen } = buildMoves(0xc0ffee, 90);
  const rng = mulberry32(0x1234);
  const timings = buildTimings(moves, { rng, sameSecond: [41, 42], splitPly: 30 });
  const deliveries = buildMainDeliveries(moves, timings);
  const referee = refereeFrom(timings.readings);

  const plies = timings.readings.slice(1).map((r) => {
    const slices = deliveries
      .filter((d) => d.ply === r.ply && (d.event === 'stop' || d.event === 'resume'))
      .flatMap((d) => d.frames.filter((f) => f.seq === r.seq && f.player === playerIndex(r.color)))
      .map(toFrameJson);
    return {
      ply: r.ply,
      moveNo: Math.ceil(r.ply / 2),
      color: r.color,
      seq: r.seq,
      san: moves[r.ply - 1].san,
      uci: moves[r.ply - 1].uci,
      from: moves[r.ply - 1].from,
      to: moves[r.ply - 1].to,
      fenAfter: moves[r.ply - 1].fenAfter,
      resumeMs: r.resumeMs,
      stopMs: r.stopMs,
      thinkMs: r.thinkMs,
      resumeWall: r.resumeWall,
      stopWall: r.stopWall,
      slices,
    };
  });

  const feed = deliveries.map((d) => ({
    id: d.id,
    label: d.label,
    ply: d.ply ?? null,
    event: d.event || null,
    slice: d.slice || null,
    sameSecond: !!d.sameSecond,
    frames: d.frames.map(toFrameJson),
  }));

  const score = {
    meta: {
      event: '双棋钟回放样谱',
      site: 'Local',
      date: '2025.01.01',
      round: '1',
      white: '白方 · 样谱',
      black: '黑方 · 样谱',
      result: '*',
      initialMs: INITIAL_MS,
      incrementMs: INCREMENT_MS,
      startFen,
      plies: moves.length,
    },
    moves,
    plies,
    referee,
    cases: {
      sameSecond: { plies: timings.sameSecond, note: '两方在同一整秒内落子，停钟帧等时间戳、乱序到达' },
      splitField: { ply: timings.splitPly, note: '停钟用时被拆成秒/毫秒/更正三块，未集齐不扣钟' },
    },
    feed,
  };

  const frameCount = writeStream(path.join(dataDir, 'stream.bin'), deliveries);

  const recovery = buildRecovery();
  const recoveryReferee = refereeFrom(recovery.timings.readings, recovery.corrected);
  const recoveryPlies = recovery.timings.readings.slice(1).map((r) => ({
    ply: r.ply,
    moveNo: Math.ceil(r.ply / 2),
    color: r.color,
    seq: r.seq,
    san: recovery.moves[r.ply - 1].san,
    uci: recovery.moves[r.ply - 1].uci,
    from: recovery.moves[r.ply - 1].from,
    to: recovery.moves[r.ply - 1].to,
    fenAfter: recovery.moves[r.ply - 1].fenAfter,
    resumeMs: r.resumeMs,
    stopMs: r.stopMs,
    correctedMs: recovery.corrected[r.ply] ?? null,
  }));
  const recoveryDoc = {
    meta: {
      event: '恢复现场',
      site: 'Local',
      date: '2025.01.01',
      round: 'R',
      white: '白方 · 恢复',
      black: '黑方 · 恢复',
      result: '*',
      initialMs: INITIAL_MS,
      incrementMs: INCREMENT_MS,
      startFen,
      plies: recovery.moves.length,
    },
    moves: recovery.moves,
    plies: recoveryPlies,
    referee: recoveryReferee,
    corrected: recovery.corrected,
    split: recovery.split,
    steps: recovery.steps.map((s) => ({
      id: s.id,
      label: s.label,
      phase: s.phase,
      ply: s.ply ?? null,
      correction: s.correction ?? null,
      partial: !!s.partial,
      completes: !!s.completes,
      frames: s.frames.map((f) => toFrameJson({ ...f, delivery: s.id })),
    })),
  };

  fs.writeFileSync(path.join(dataDir, 'score.json'), JSON.stringify(score));
  fs.writeFileSync(path.join(dataDir, 'recovery.json'), JSON.stringify(recoveryDoc));

  const bytes = fs.statSync(path.join(dataDir, 'stream.bin')).size;
  console.log(`main: ${moves.length} plies, ${deliveries.length} deliveries, ${frameCount} frames, ${bytes} bytes`);
  console.log(`recovery: ${recovery.moves.length} plies, ${recovery.steps.length} steps, corrections ${JSON.stringify(recovery.corrected)}`);
  console.log(`cases: sameSecond=${timings.sameSecond.join(',')} splitField=${timings.splitPly}`);
}

main();
