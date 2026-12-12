// Fixed 24-byte clock frames. A frame carries one slice of a logical event;
// arbitrary chunk boundaries may fall anywhere, including inside a frame.
//
// Slice masks: SEC (whole seconds), MILLIS (0..999), CORR (signed adjustment
// for a timing slice, or the absolute face value for a CORRECT event).
// A logical event is only usable once every slice its producer declared has
// arrived, so a partially delivered timing value never moves a clock.

export const FRAME_SIZE = 24;
export const MAGIC = 0xc1;
export const VERSION = 1;

export const SEC = 1;
export const MILLIS = 2;
export const CORR = 4;

export const KIND = {
  START: 0,
  STOP: 1,
  RESUME: 2,
  CORRECT: 3,
  // A player/arbiter actively halting the clock. It carries the true stop
  // instant even when its confirmation is delayed across packets, so it is
  // the authoritative "did this stop before the line" evidence.
  MANUAL_STOP: 4,
  // A note written down after the fact ("补写说明"). It never moves a clock;
  // by itself it cannot prove a stop happened before the line.
  EXPLAIN: 5,
};
export const KIND_NAME = ['start', 'stop', 'resume', 'correct', 'manual_stop', 'explain'];
export const PLAYERS = ['white', 'black'];

// Byte offsets used by the gap-replay harness.
export const OFFSET = {
  PLAYER: 4,
  KIND: 5,
  SEQ: 6,
  TOTAL: 8,
  HAVE: 9,
  SECONDS: 10,
  MILLIS: 14,
  CORRECTION: 16,
  TIMESTAMP: 20,
  END: 24,
};

// kind occupies three bits (0..5) so the evidence kinds do not alias lower
// seqs; the previous 2-bit packing collided once MANUAL_STOP/EXPLAIN existed.
export function eventKey(game, player, seq, kind) {
  return ((game * 2 + player) * 65536 + seq) * 8 + kind;
}

export function encodeFrame(frame) {
  const {
    game = 1, player = 0, seq = 0, kind = 0,
    totalMask = SEC | MILLIS, haveMask = SEC | MILLIS,
    seconds = 0, millis = 0, correction = 0, timestampMs = 0,
  } = frame;
  const b = new Uint8Array(FRAME_SIZE);
  b[0] = MAGIC;
  b[1] = VERSION;
  b[2] = game & 0xff;
  b[3] = (game >> 8) & 0xff;
  b[4] = player & 1;
  b[5] = kind;
  b[6] = seq & 0xff;
  b[7] = (seq >> 8) & 0xff;
  b[8] = totalMask;
  b[9] = haveMask;
  writeI32(b, OFFSET.SECONDS, seconds);
  b[14] = millis & 0xff;
  b[15] = (millis >> 8) & 0xff;
  writeI32(b, OFFSET.CORRECTION, correction);
  writeU32(b, OFFSET.TIMESTAMP, timestampMs);
  return b;
}

export function decodeFrame(b, o = 0) {
  return {
    game: b[o + 2] | (b[o + 3] << 8),
    player: b[o + 4] & 1,
    kind: b[o + 5],
    seq: b[o + 6] | (b[o + 7] << 8),
    totalMask: b[o + 8],
    haveMask: b[o + 9],
    seconds: readI32(b, o + 10),
    millis: b[o + 14] | (b[o + 15] << 8),
    correction: readI32(b, o + 16),
    timestampMs: readU32(b, o + 20),
  };
}

export function encodeFrames(frames) {
  const out = new Uint8Array(frames.length * FRAME_SIZE);
  frames.forEach((f, i) => out.set(encodeFrame(f), i * FRAME_SIZE));
  return out;
}

function readI32(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) | 0;
}

function readU32(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function writeI32(b, o, v) {
  b[o] = v & 0xff;
  b[o + 1] = (v >> 8) & 0xff;
  b[o + 2] = (v >> 16) & 0xff;
  b[o + 3] = (v >> 24) & 0xff;
}

function writeU32(b, o, v) {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

export function requiredMask(totalMask, kind) {
  if (kind === KIND.CORRECT) return CORR;
  return SEC | (totalMask & (MILLIS | CORR));
}

export function frameValue(event) {
  if (event.kind === KIND.CORRECT) return event.correction;
  const corr = event.haveMask & CORR ? event.correction : 0;
  return event.seconds * 1000 + event.millis + corr;
}

// Reads a byte stream in fixed-size frames. Chunk boundaries are irrelevant.
export class FrameReader {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.buffer = new Uint8Array(FRAME_SIZE);
    this.fill = 0;
  }

  push(chunk) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    let o = 0;
    while (o < bytes.length) {
      const take = Math.min(FRAME_SIZE - this.fill, bytes.length - o);
      this.buffer.set(bytes.subarray(o, o + take), this.fill);
      this.fill += take;
      o += take;
      if (this.fill === FRAME_SIZE) {
        if (this.buffer[0] !== MAGIC || this.buffer[1] !== VERSION) {
          throw new Error('bad frame header');
        }
        this.onFrame(decodeFrame(this.buffer));
        this.fill = 0;
      }
    }
  }
}

// Merges slices of one logical event. Emits on first completion, and again
// as a revision if a late slice changes the value (a producer that sent
// seconds first and the declared milliseconds later). Partial values are
// never emitted.
export class EventAssembler {
  constructor() {
    this.pending = new Map();
    this.settled = new Map();
    this.completed = [];
    this.reader = new FrameReader((f) => this.frame(f));
  }

  frame(f) {
    const key = eventKey(f.game, f.player, f.seq, f.kind);
    const settled = this.settled.get(key);
    if (settled && isDuplicate(settled, f)) return;

    let e = this.pending.get(key);
    if (!e) {
      e = settled
        ? { ...settled, revision: settled.revision + 1, late: true }
        : {
            key, game: f.game, player: f.player, seq: f.seq, kind: f.kind,
            totalMask: 0, haveMask: 0, seconds: 0, millis: 0, correction: 0,
            timestampMs: 0, revision: 1, firstSeenMs: Infinity,
          };
      this.pending.set(key, e);
    }
    mergeSlice(e, f);
    const required = requiredMask(e.totalMask, e.kind);
    if ((e.haveMask & required) === required) {
      finish(e);
      this.pending.delete(key);
      this.settled.set(key, e);
      this.completed.push(e);
    }
  }

  push(chunk) {
    this.reader.push(chunk);
    return this.drain();
  }

  ingestFrames(frames) {
    for (const f of frames) this.frame(f);
    return this.drain();
  }

  drain() {
    if (this.completed.length === 0) return EMPTY;
    const out = this.completed;
    this.completed = [];
    return out;
  }

  partial(game, player, seq, kind) {
    return this.pending.get(eventKey(game, player, seq, kind)) || null;
  }

  partialsForPlayer(game, player) {
    const out = [];
    for (const e of this.pending.values()) {
      if (e.game === game && e.player === player) out.push(e);
    }
    out.sort((a, b) => a.seq - b.seq || a.kind - b.kind);
    return out;
  }

  pendingList() {
    return [...this.pending.values()];
  }

  settledEvents() {
    return [...this.settled.values()];
  }

  finish() {
    return this.drain();
  }
}

function mergeSlice(e, f) {
  e.totalMask |= f.totalMask;
  e.haveMask |= f.haveMask;
  if (f.haveMask & SEC) e.seconds = f.seconds;
  if (f.haveMask & MILLIS) e.millis = f.millis;
  if (f.haveMask & CORR) e.correction = f.correction;
  if (f.timestampMs && (e.timestampMs === 0 || f.haveMask & SEC)) e.timestampMs = f.timestampMs;
  if (f.timestampMs && f.timestampMs < e.firstSeenMs) e.firstSeenMs = f.timestampMs;
}

function isDuplicate(settled, f) {
  if ((f.haveMask & ~settled.haveMask) !== 0) return false;
  if (f.haveMask & SEC && f.seconds !== settled.seconds) return false;
  if (f.haveMask & MILLIS && f.millis !== settled.millis) return false;
  if (f.haveMask & CORR && f.correction !== settled.correction) return false;
  return true;
}

function finish(e) {
  e.complete = true;
  e.precision = e.kind === KIND.CORRECT || e.haveMask & MILLIS ? 'ms' : 'sec';
  e.readingMs = frameValue(e);
  e.hasCorr = e.kind !== KIND.CORRECT && (e.haveMask & CORR) !== 0;
  if (e.firstSeenMs === Infinity) e.firstSeenMs = e.timestampMs;
}

const EMPTY = Object.freeze([]);
