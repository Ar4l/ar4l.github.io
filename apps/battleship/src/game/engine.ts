import { ENERGY_CAP, HOLD_CAP, ITEMS, footprint, itemParamsValid, SONAR, TORPEDO } from './items';
import { resolveAttack, resolvedCells, strikeCells } from './resolve';
import { geoOf, neighbours8, normConfig, shipCells } from './rules';
import { seededRng } from './seeded';
import type { Answer, Attack, Cell, Config, Fleet, Geo, ItemId, Ship } from './types';

type Phase = 'myTurn' | 'awaitingAnswer' | 'theirTurn' | 'over';

export interface BoardView {
  /** Resolved cells (fired at, struck, or crossed by a torpedo). Islands start in here: they can't be fired at. */
  shot: Set<Cell>;
  /** Resolved cells that hold a ship. */
  hit: Set<Cell>;
  /** Known placement of each sunk ship, by fleet index. */
  sunk: (Ship | null)[];
  /** Display-only inferred water (sonar 0, torpedo path; no-touch: around sunk ships and diagonal to hits). */
  known: Set<Cell>;
  sonar: { a: Cell; count: number }[];
  /** Cells resolved by the most recent attack on this board. */
  last: Cell[];
  /** Pickups: item squares on this board, for its attacker to collect. */
  pick: Map<Cell, ItemId>;
}

interface Stats {
  shots: number;
  hits: number;
  turns: number;
  items: number;
}

/** A game of 2 to 4 players. Players are seats 0..n-1 (the host is 0); everything "per seat" is an array by seat. */
export interface Match {
  config: Config;
  /** Board size, fleet and islands for this game. */
  geo: Geo;
  fleet: Fleet;
  n: number;
  /** My seat. */
  me: number;
  /** The seat that started. */
  first: number;
  /** One board per seat, as every player knows it. */
  boards: BoardView[];
  /** The opponent whose board I look at and attack. */
  aim: number;
  /** boards[aim]: their board, as I know it. */
  readonly target: BoardView;
  /** My board, with the attacks on it. */
  readonly own: BoardView;
  /** The seat on turn. */
  turn: number;
  phase: Phase;
  /** Per seat: 0 playing, 1 fleet sunk, 2 left the game. */
  out: number[];
  energy: number[];
  /** Pickups: items held, in the order collected. */
  inv: ItemId[][];
  /** The attack waiting for its answer: mine, or (3 and 4 players) one between two others. */
  open: { by: number; at: number; attack: Attack } | null;
  /** My attack waiting for its answer. */
  readonly pending: Attack | null;
  /** Per board: every attack on it and the answer given; replayed at reveal. */
  log: { attack: Attack; answer: Answer }[][];
  /** Simultaneous salvo (2 players): this round's halves by attacker, applied together once both are in. */
  round: ([Attack, Answer] | undefined)[];
  winner: 'me' | 'them' | 'draw' | null;
  stats: Stats[];
}

const newBoard = (g: Geo): BoardView => ({ shot: new Set(g.islands), hit: new Set(), sunk: g.fleet.map(() => null), known: new Set(), sonar: [], last: [], pick: new Map() });

/** `first`: the seat that starts (the next one still in, if it left). `gone`: seats that left before this game. */
export function createMatch(config: Config, fleet: Fleet, first = 0, n = 2, me = 0, gone: number[] = []): Match {
  const geo = geoOf(config);
  const each = <T>(f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));
  const m: Match = {
    config: normConfig(config, n > 2),
    geo,
    fleet,
    n,
    me,
    first,
    boards: each(() => newBoard(geo)),
    aim: me,
    get target() {
      return this.boards[this.aim]!;
    },
    get own() {
      return this.boards[me]!;
    },
    turn: first,
    phase: 'over',
    out: each((i) => (gone.includes(i) ? 2 : 0)),
    energy: each(() => 0),
    inv: each(() => []),
    open: null,
    get pending() {
      const o = this.open;
      return o && o.by === me ? o.attack : null;
    },
    log: each(() => []),
    round: [],
    winner: null,
    stats: each(() => ({ shots: 0, hits: 0, turns: 0, items: 0 })),
  };
  m.aim = next(m, me);
  if (m.out[first]) m.first = next(m, first);
  // Simultaneous: nobody goes first, both pick at once.
  startTurn(m, m.config.turns > 1 ? me : m.first);
  return m;
}

/** The next seat after `s` that is still playing. */
export function next(m: Match, s: number): number {
  for (let k = m.n; k-- && m.out[(s = (s + 1) % m.n)]; );
  return s;
}

export const sunkCount = (b: BoardView): number => b.sunk.filter(Boolean).length;
/** Cells of `b` that can still be fired at. */
export const untargeted = (m: Match, b: BoardView = m.target): Cell[] => Array.from({ length: m.geo.n ** 2 }, (_, c) => c).filter((c) => !b.shot.has(c));

/** Pickup kinds, weighted: Sonar 3, Torpedo, Cross and Line 2, Airstrike 1 (PLAN.md §7). */
const PICKS = '0001122334';

/** My view moves off a board that is out. */
const look = (m: Match): void => void (m.out[m.aim] && (m.aim = next(m, m.me)));

/** Give `s` the turn, or leave it with them. */
function go(m: Match, s: number): void {
  m.turn = s;
  m.phase = s === m.me ? 'myTurn' : 'theirTurn';
  look(m);
}

function startTurn(m: Match, s: number): void {
  const t = ++m.stats[s]!.turns;
  go(m, s);
  if (!m.config.items) return;
  if (!m.config.pickups) return void (m.energy[s] = Math.min(ENERGY_CAP, m.energy[s]! + 1));
  // Pickups (2 players): on turns 1, 4, 7… a new item square appears on the board s attacks, while fewer
  // than 2 show. It comes from the seed, the side and the turn only, so it says nothing about ships.
  const b = m.boards[next(m, s)]!;
  const free = untargeted(m, b).filter((c) => !b.pick.has(c));
  const rng = seededRng((m.geo.seed << 16) | (+(s !== m.first) << 12) | t);
  if (t % 3 === 1 && b.pick.size < 2 && free.length) b.pick.set(free[rng(free.length)]!, +PICKS[rng(PICKS.length)]! as ItemId);
}

/** Pay for an item: energy, or (pickups) one held. `sign` -1 gives the energy back. */
function pay(m: Match, s: number, a: Attack, sign = 1): void {
  if (a.k !== 'item') return;
  const inv = m.inv[s]!;
  if (m.config.pickups) inv.splice(inv.indexOf(a.item), 1);
  else m.energy[s]! -= sign * ITEMS[a.item]!.cost;
}

/** Shots `by` must fire at `at` this turn (Salvo: ships afloat, at most 5, capped by untargeted cells). */
export const shotsAllowed = (m: Match, by = m.me, at = m.aim): number =>
  m.config.turns ? Math.min(5, m.geo.fleet.length - sunkCount(m.boards[by]!), m.geo.n ** 2 - m.boards[at]!.shot.size) : 1;

/** null when `by` may make this attack on `at`'s board, else a reason. */
export function legalAttack(m: Match, attack: Attack, by = m.me, at = m.aim): string | null {
  // Simultaneous: they may fire any time in the round, once; I fire while picking.
  if (m.phase === 'over' || m.round[by] || (!(m.config.turns > 1 && by !== m.me) && (m.turn !== by || m.open))) return 'not their turn';
  if (at === by || m.out[at] !== 0) return 'attacked a player who is out';
  const board = m.boards[at]!;
  if (attack.k === 'fire') {
    const n = shotsAllowed(m, by, at);
    const cells = attack.cells;
    if (cells.length !== n) return `fired ${cells.length} shots, expected ${n}`;
    if (cells.some((c) => !Number.isInteger(c) || c < 0 || c >= m.geo.n ** 2)) return 'shot off the board';
    if (cells.some((c) => m.geo.islands.has(c))) return 'fired at an island';
    return new Set(cells).size < n || cells.some((c) => board.shot.has(c)) ? 'fired at the same cell twice' : null;
  }
  const def = ITEMS[attack.item]!;
  const pk = m.config.pickups;
  return !m.config.items
    ? 'used an item outside Items mode'
    : !itemParamsValid(m.geo, attack.item, attack.a, attack.b)
      ? 'used an item with invalid inputs'
      : (pk ? !m.inv[by]!.includes(attack.item) : m.energy[by]! < def.cost)
        ? `used ${def.name} without ${pk ? 'holding it' : 'enough energy'}`
        : footprint(m.geo, attack.item, attack.a, attack.b).every((c) => board.shot.has(c))
          ? 'used an item on cells already fired at'
          : null;
}

/** Fewer than two fleets are left: the game is over. Simultaneous: both can go down in the same round, a draw. */
function over(m: Match): boolean {
  const live = m.out.flatMap((o, i) => (o ? [] : i));
  if (live.length > 1) return false;
  m.winner = live.length ? (live[0] === m.me ? 'me' : 'them') : 'draw';
  m.phase = 'over';
  return true;
}

/**
 * Record `by`'s attack on `at`'s board and its answer, then pass the turn or end the game.
 * Extra shot (Classic, Items, Russian): any hit, by a shot or an item other than
 * sonar, gives the same player another turn, without the turn's energy.
 */
function apply(m: Match, by: number, at: number, attack: Attack, answer: Answer): void {
  const g = m.geo;
  const board = m.boards[at]!;
  const st = m.stats[by]!;
  const learn = (cells: Cell[]) => cells.forEach((c) => board.shot.has(c) || board.known.add(c));
  const cells = resolvedCells(g, attack, answer, board.shot);
  m.log[at]!.push({ attack, answer });
  cells.forEach((c) => {
    const p = board.pick.get(c);
    board.shot.add(c);
    // Pickups: shooting an item square, hit or miss, collects it (lost when the hold is full).
    if (p !== undefined && board.pick.delete(c) && m.inv[by]!.length < HOLD_CAP) m.inv[by]!.push(p);
  });
  board.last = cells;
  if (attack.k === 'item') st.items++;
  if (answer.k === 'sonar') {
    const fp = footprint(g, SONAR, (attack as { a: number }).a, 0);
    board.sonar.push({ a: fp[4]!, count: answer.count });
    if (!answer.count) learn(fp);
  } else {
    const torpedo = attack.k === 'item' && attack.item === TORPEDO;
    if (torpedo) cells.forEach((c) => c === answer.entries[0]?.cell || board.known.add(c));
    for (const e of answer.entries) {
      if (e.code) board.hit.add(e.cell);
      // Ships are straight and can't touch: a hit's diagonal neighbours are water.
      if (e.code && g.noTouch) learn(neighbours8(e.cell, g.n).filter((c) => c % g.n !== e.cell % g.n && Math.abs(c - e.cell) !== 1));
      if (e.code > 1 && e.ship) {
        board.sunk[e.code - 2] = e.ship;
        if (g.noTouch) shipCells(g, e.ship, e.code - 2)!.forEach((c) => learn(neighbours8(c, g.n)));
      }
    }
    st.shots += answer.entries.length || +torpedo;
    st.hits += answer.entries.filter((e) => e.code).length;
  }
  if (sunkCount(board) === g.fleet.length) m.out[at] = 1;
  if (over(m) || m.config.turns > 1) return;
  // An attacker who left meanwhile gets no extra shot.
  if (m.config.extraShot && !m.out[by] && answer.k === 'cells' && answer.entries.some((e) => e.code)) go(m, by);
  else startTurn(m, next(m, by));
}

/** Record or (simultaneous, 2 players) hold a half round; once both halves are in, apply them and start the next round. */
function half(m: Match, by: number, at: number, attack: Attack, answer: Answer): void {
  if (m.config.turns < 2) return apply(m, by, at, attack, answer);
  m.round[by] = [attack, answer];
  const them = 1 - m.me;
  const [a, b] = [m.round[m.me], m.round[them]];
  if (!a || !b) return;
  m.round = [];
  apply(m, m.me, them, ...a);
  apply(m, them, m.me, ...b);
  if (m.phase !== 'over') startTurn(m, m.me);
}

/** I attack the board I look at. Throws if illegal (the UI prevents it). */
export function localAttack(m: Match, attack: Attack): Match {
  const r = legalAttack(m, attack);
  if (r) throw new Error(r);
  pay(m, m.me, attack);
  m.open = { by: m.me, at: m.aim, attack };
  m.phase = 'awaitingAnswer';
  return m;
}

/**
 * `by` attacks `at`: validate and advance. An attack on me returns my honest answer;
 * one between two others (3 and 4 players) stays open until its answer arrives.
 */
export function remoteAttack(m: Match, attack: Attack): { answer: Answer } | { cheat: string };
export function remoteAttack(m: Match, attack: Attack, by: number, at: number): { answer: Answer } | { cheat: string } | { open: boolean };
export function remoteAttack(m: Match, attack: Attack, by = 1 - m.me, at = m.me): { answer: Answer } | { cheat: string } | { open: boolean } {
  // 3 and 4 players: the target left while this attack was on its way, so it never happened.
  if (m.n > 2 && m.out[at]) return { open: false };
  const r = legalAttack(m, attack, by, at);
  if (r) return { cheat: 'they ' + r };
  pay(m, by, attack);
  if (at !== m.me) return (m.open = { by, at, attack }), { open: true };
  const answer = resolveAttack(m.geo, m.fleet, m.own.shot, attack);
  half(m, by, at, attack, answer);
  // Simultaneous: this may have applied their answer to me as well.
  const why = hidden(m, by);
  return why ? { cheat: why } : { answer };
}

/** Live checks on an answer to the open attack. null when plausible. */
function checkAnswer(m: Match, answer: Answer): string | null {
  const o = m.open;
  const g = m.geo;
  if (!o) return 'they answered without an attack';
  const attack = o.attack;
  const b = m.boards[o.at]!;
  if ((attack.k === 'item' && attack.item === SONAR) !== (answer.k === 'sonar')) return 'they sent the wrong kind of answer';
  if (answer.k === 'sonar')
    return answer.count > footprint(g, SONAR, (attack as { a: number }).a, 0).filter((c) => !b.shot.has(c)).length || answer.count > g.total - b.hit.size
      ? 'they reported an impossible sonar count'
      : null;
  const entries = answer.entries;
  if (attack.k === 'item' && attack.item === TORPEDO) {
    const e = entries[0];
    if (entries.length > 1) return 'they reported more than one torpedo hit';
    if (e && (!footprint(g, TORPEDO, attack.a, attack.b).includes(e.cell) || b.shot.has(e.cell) || !e.code)) return 'they reported an invalid torpedo result';
  } else {
    const want = strikeCells(g, attack, b.shot);
    if (want.length !== entries.length || want.some((c, i) => entries[i]!.cell !== c)) return 'they answered for the wrong cells';
  }
  const hits = new Set(b.hit);
  const claimed = new Set<Cell>();
  b.sunk.forEach((s, i) => s && shipCells(g, s, i)!.forEach((c) => claimed.add(c)));
  for (const e of entries) {
    if (e.code) hits.add(e.cell);
    if (e.code < 2) continue;
    const i = e.code - 2;
    if (i >= g.fleet.length) return 'they reported a ship that is not in the fleet';
    if (!e.ship || b.sunk[i]) return 'they reported a ship sunk twice';
    const cells = shipCells(g, e.ship, i);
    if (!cells?.includes(e.cell) || cells.some((c) => !hits.has(c) || claimed.has(c))) return 'they reported a sunk ship that does not match their hits';
    cells.forEach((c) => claimed.add(c));
  }
  return hits.size > g.total ? 'they reported more hits than there are ship cells' : null;
}

/** Apply the target's answer to the open attack. */
export function applyAnswer(m: Match, answer: Answer): { ok: true } | { cheat: string } {
  const r = checkAnswer(m, answer);
  if (r) return { cheat: r };
  const { by, at, attack } = m.open!;
  m.open = null;
  half(m, by, at, attack, answer);
  const why = hidden(m, at);
  return why ? { cheat: why } : { ok: true };
}

/** After answers are applied to seat `s`'s board: did they hide a sunk ship? */
function hidden(m: Match, s: number): string | null {
  const b = m.boards[s]!;
  return m.phase === 'over' || m.out[s] ? null : b.hit.size === m.geo.total ? 'they hid a sunk ship' : b.shot.size === m.geo.n ** 2 ? 'every cell was fired at but not every ship was sunk' : null;
}

/**
 * 3 and 4 players: seat `s` left. An unanswered attack on them never happened (the
 * attacker gets the energy back and moves again); one by them still gets its answer.
 */
export function drop(m: Match, s: number): void {
  const o = m.open;
  if (m.phase === 'over') return;
  m.out[s] = 2;
  if (o?.at === s) {
    m.open = null;
    pay(m, o.by, o.attack, -1);
  }
  if (over(m)) return;
  // An attack still open moves the turn on when its answer arrives.
  if (m.open) look(m);
  else if (m.out[m.turn]) startTurn(m, next(m, m.turn));
  else go(m, m.turn);
}
