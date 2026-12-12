// Clock event protocol.
// A feed is a list of records; each record covers one player and carries
// one or more raw clock readings ("parts"). Wire layout per reading:
//
//   [gameId][playerId][seq][kind][value...]
//
// `value` may arrive in three blocks — seconds, milliseconds, and a
// correction. Blocks are byte-gapped in transit and can be split again;
// a player is only known once the opening seconds block has been seen.
// Duplicate seqs (two sides landing in the same second) are legal and
// are resolved by total order, never by a clock-side guess.

export const PLAYERS = ['white', 'black'];

export const KIND = {
  START: 'start',
  STOP: 'stop',
  RESUME: 'resume',
  CORRECT: 'correct',
};

// Field layout that the replay harness permutes: every byte gap is a cut.
export const FIELD = {
  GAME: 0,
  PLAYER: 1,
  SEQ: 2,
  KIND: 3,
  SECONDS: 4,
  MILLIS: 5,
  CORRECTION: 6,
};

const PLAYER_BIT = 1;
const SEQ_BITS = 56;

// Total-order key for readings that tie on (player, seq, kind).
// The low bit is the player; the rest is "same-instant" ordinal.
export function orderKey(player, instantId) {
  return (BigInt(instantId) << 1n) | BigInt(player === PLAYERS[0] ? 0 : PLAYER_BIT);
}

export function encodeRecord(record) {
  const parts = record.parts;
  const bytes = [record.game, record.player === 'white' ? 0 : 1, record.seq, record.kind];
  for (const part of parts) bytes.push(part);
  return bytes;
}

export function decodeRecord(bytes) {
  const [game, playerBit, seq, kind, ...parts] = bytes;
  return { game, player: playerBit === 0 ? 'white' : 'black', seq, kind, parts };
}

export function encodeSeq(seq) {
  return Number(BigInt(seq) & ((1n << BigInt(SEQ_BITS)) - 1n));
}

export function compareReadings(a, b) {
  return a.order < b.order ? -1 : a.order > b.order ? 1 : 0;
}
