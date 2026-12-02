import { describe, expect, it, vi } from 'vitest';
import { Controller } from '../../src/app/controller';
import { lie } from '../../src/app/debug';
import { applyAnswer, createMatch, drop, legalAttack, localAttack, next, remoteAttack, shotsAllowed, untargeted } from '../../src/game/engine';
import { resolveAttack } from '../../src/game/resolve';
import { shipCells } from '../../src/game/rules';
import type { Attack, Config, Fleet } from '../../src/game/types';
import type { RoomEvents } from '../../src/net/room';
import { memoryPair, type Transport } from '../../src/net/transport';
import { decode, encode, type Msg } from '../../src/proto/codec';
import { FLEET_A, FLEET_B, G as G10, cfgOf } from './helpers';

// 3 and 4 players: the engine by seat, the wire format, and whole games through a host that relays.
vi.stubGlobal('localStorage', undefined);

const until = async (f: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 2));
  }
};
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const fire = (...cells: number[]): Attack => ({ k: 'fire', cells });
const cellsOf = (f: Fleet) => f.flatMap((s, i) => shipCells(G10, s, i)!);
const sorted = (s: Iterable<number>) => [...s].sort((a, b) => a - b);

describe('codec: 3 and 4 players', () => {
  it('PLAYERS carries the seat and every name', () => {
    const m: Msg = { t: 'players', you: 2, names: ['Ann', '', 'Zoë'] };
    expect(decode(encode(m))).toEqual(m);
    expect(decode(encode({ t: 'players', you: 4, names: ['a', 'b', 'c', 'd'] }))).toBeNull();
    expect(decode(encode({ t: 'players', you: 0, names: ['a', 'b', 'c', 'd', 'e'] }))).toBeNull();
  });
  it('FIRE and USE name the seat attacked; without one a shot is still 2 bytes', () => {
    expect(encode({ t: 'fire', cells: [7] })).toHaveLength(2);
    expect(decode(encode({ t: 'fire', cells: [7] }))).toEqual({ t: 'fire', cells: [7] });
    expect(decode(encode({ t: 'fire', cells: [7, 195], at: 3 }))).toEqual({ t: 'fire', cells: [7, 195], at: 3 });
    expect(decode(encode({ t: 'fire', cells: [7], at: 0 }))).toEqual({ t: 'fire', cells: [7], at: 0 });
    expect(decode(Uint8Array.of(16, 7, 204))).toBeNull(); // seat 4
    expect(decode(Uint8Array.of(16, 203))).toBeNull(); // a seat and no cell
    expect(decode(encode({ t: 'use', item: 2, a: 44, b: 0, at: 1 }))).toEqual({ t: 'use', item: 2, a: 44, b: 0, at: 1 });
    expect(decode(encode({ t: 'use', item: 2, a: 44, b: 0 }))).toEqual({ t: 'use', item: 2, a: 44, b: 0 });
    expect(decode(Uint8Array.of(18, 2, 44, 0, 4))).toBeNull();
  });
});

/** One match per seat, all with the same fleet list; `play` runs an attack through every view. */
function table(fleets: Fleet[], c: Partial<Config> = {}, first = 0, gone: number[] = []) {
  const ms = fleets.map((f, me) => createMatch(cfgOf(c), f, first, fleets.length, me, gone));
  const play = (by: number, at: number, attack: Attack) => {
    ms[by]!.aim = at;
    localAttack(ms[by]!, attack);
    let answer;
    for (const m of ms) {
      if (m.me === by || m.out[m.me]! > 1) continue;
      const r = remoteAttack(m, attack, by, at);
      if ('cheat' in r) throw new Error(r.cheat);
      if ('answer' in r) answer = r.answer;
    }
    for (const m of ms) if (m.me !== at && m.out[m.me]! < 2) expect(applyAnswer(m, answer!)).toEqual({ ok: true });
    return answer!;
  };
  return { ms, play };
}

describe('engine: 3 and 4 players', () => {
  const F = [FLEET_A, FLEET_B, FLEET_A];

  it('turns go round the seats; every view agrees on every board', () => {
    const { ms, play } = table(F, {}, 1);
    expect(ms.map((m) => m.phase)).toEqual(['theirTurn', 'myTurn', 'theirTurn']);
    expect(ms.map((m) => m.aim)).toEqual([1, 2, 0]);
    play(1, 0, fire(0)); // a hit on seat 0, no extra shot
    expect(ms.map((m) => m.turn)).toEqual([2, 2, 2]);
    play(2, 1, fire(55));
    play(0, 2, fire(99));
    expect(ms.map((m) => m.turn)).toEqual([1, 1, 1]);
    for (const m of ms) expect(m.boards.map((b) => sorted(b.shot))).toEqual([[0], [55], [99]]);
    for (const m of ms) expect(m.boards[0]!.hit.has(0)).toBe(true);
    expect(legalAttack(ms[0]!, fire(1))).toBe('not their turn');
    expect(legalAttack(ms[1]!, fire(0), 1, 0)).toMatch(/twice/); // a cell someone else already shot
    expect(legalAttack(ms[1]!, fire(1), 1, 1)).toMatch(/out/); // their own board
    expect(legalAttack(ms[1]!, fire(1), 1, 3)).toMatch(/out/); // no such seat
  });

  it('a sunk fleet is out and skipped; the last fleet afloat wins', () => {
    const { ms, play } = table(F, { extraShot: true });
    const b = cellsOf(FLEET_B);
    b.forEach((c) => play(0, 1, fire(c))); // seat 0 keeps hitting seat 1
    expect(ms.map((m) => m.out)).toEqual([[0, 1, 0], [0, 1, 0], [0, 1, 0]]);
    expect(ms.map((m) => m.phase)).toEqual(['myTurn', 'theirTurn', 'theirTurn']);
    expect(ms[0]!.aim).toBe(2); // my view moved off the sunk board
    expect(ms.map((m) => m.winner)).toEqual([null, null, null]);
    play(0, 2, fire(99)); // a miss: seat 1 is skipped
    expect(ms.map((m) => m.turn)).toEqual([2, 2, 2]);
    play(2, 0, fire(99));
    cellsOf(FLEET_A).forEach((c) => play(0, 2, fire(c)));
    expect(ms.map((m) => m.winner)).toEqual(['me', 'them', 'them']);
    expect(ms.map((m) => m.out.indexOf(0))).toEqual([0, 0, 0]);
    expect(ms[0]!.stats[0]).toMatchObject({ shots: 35, hits: 34 });
  });

  it('Salvo: shots follow the ships I have left, whoever I fire at', () => {
    const { ms, play } = table(F, { turns: 1 });
    play(0, 1, fire(1, 11, 21, 31, 41)); // seat 1's destroyer (2 cells) sunk, and more
    expect(shotsAllowed(ms[1]!, 1, 2)).toBe(4);
    expect(shotsAllowed(ms[1]!)).toBe(4);
    expect(legalAttack(ms[1]!, fire(50, 51, 52, 53, 54), 1, 2)).toMatch(/expected 4/);
  });

  it('a player who leaves is skipped; two left play on, one left wins', () => {
    const { ms } = table([FLEET_A, FLEET_B, FLEET_A, FLEET_B], {}, 2);
    ms.forEach((m) => m.me === 2 || drop(m, 2)); // on turn when leaving
    expect(ms.filter((m) => m.me !== 2).map((m) => [m.turn, m.phase])).toEqual([[3, 'theirTurn'], [3, 'theirTurn'], [3, 'myTurn']]);
    ms.forEach((m) => m.me === 0 || drop(m, 0));
    expect(ms[1]!.winner).toBeNull();
    drop(ms[1]!, 3);
    expect([ms[1]!.winner, ms[1]!.phase]).toEqual(['me', 'over']);
  });

  it('an unanswered attack on a player who leaves never happened: energy back, same turn', () => {
    const { ms } = table(F, { items: true });
    const sonar: Attack = { k: 'item', item: 0, a: 11, b: 0 };
    ms.forEach((m) => (m.energy[0] = 6));
    localAttack(ms[0]!, sonar);
    expect(remoteAttack(ms[2]!, sonar, 0, 1)).toEqual({ open: true });
    expect(ms[0]!.energy[0]).toBe(3);
    drop(ms[0]!, 1);
    drop(ms[2]!, 1);
    expect(ms[0]!.energy[0]).toBe(6);
    expect(ms[2]!.energy[0]).toBe(6);
    expect([ms[0]!.phase, ms[0]!.pending, ms[0]!.aim]).toEqual(['myTurn', null, 2]);
    expect([ms[2]!.phase, ms[2]!.open, ms[2]!.turn]).toEqual(['theirTurn', null, 0]);
    // An attack that was still on its way when they left is ignored by the others.
    expect(remoteAttack(ms[2]!, fire(5), 0, 1)).toEqual({ open: false });
    expect(ms[2]!.boards[1]!.shot.size).toBe(0);
  });

  it('an attacker who leaves before the answer: the answer still counts, with no extra shot', () => {
    const { ms } = table(F, { extraShot: true });
    // Seat 0 fires at seat 1 and leaves; seat 1 answered at once, seat 2 hears the answer after the leave.
    const r = remoteAttack(ms[1]!, fire(1), 0, 1) as { answer: ReturnType<typeof resolveAttack> };
    expect(remoteAttack(ms[2]!, fire(1), 0, 1)).toEqual({ open: true });
    expect(ms[1]!.turn).toBe(0); // a hit: seat 0 again
    drop(ms[1]!, 0);
    drop(ms[2]!, 0);
    expect(applyAnswer(ms[2]!, r.answer)).toEqual({ ok: true });
    expect([ms[1]!.turn, ms[2]!.turn]).toEqual([1, 1]);
    expect(sorted(ms[2]!.boards[1]!.shot)).toEqual(sorted(ms[1]!.boards[1]!.shot));
  });

  it('seats that left before the game sit out from the start', () => {
    const m = createMatch(cfgOf(), FLEET_A, 1, 4, 0, [1, 2]);
    expect([m.first, m.turn, m.aim, m.out]).toEqual([3, 3, 3, [0, 2, 2, 0]]);
    expect(next(m, 3)).toBe(0);
  });

  it('simultaneous salvo and pickups are for two players', () => {
    const m = createMatch(cfgOf({ turns: 2, items: true, pickups: true }), FLEET_A, 0, 3);
    expect([m.config.turns, m.config.pickups]).toEqual([1, false]);
    const k = createMatch(cfgOf({ items: true, pickups: true }), FLEET_A, 0, 3);
    expect([k.config.items, k.config.pickups]).toEqual([true, false]);
  });
});

/** A host and `k` guests in a code-game lobby, over in-memory links through fake rooms. */
async function lobby(k: number, config: Partial<Config> = {}) {
  const rooms: { ev: RoomEvents; locked: boolean }[] = [];
  const net = {
    openRoom: (_r: 'host' | 'guest', _c: number, ev: RoomEvents) => {
      const room = { ev, locked: false };
      rooms.push(room);
      return { leave() {}, lock: () => void (room.locked = true) };
    },
    randomCode: () => 4821,
  };
  const names = ['Ann', 'Bob', '', 'Dee'];
  const mk = (i: number) => {
    const c = new Controller(net);
    c.me.name = names[i]!;
    return c;
  };
  const H = mk(0);
  H.setConfig(config);
  H.createGame();
  const all = [H];
  const links: Transport[] = [];
  /** One more guest joins the code. */
  const join = async () => {
    const c = mk(all.length);
    const [a, b] = memoryPair();
    c.joinCode(4821);
    rooms[0]!.ev.transport(a);
    rooms.at(-1)!.ev.transport(b);
    links.push(b);
    all.push(c);
    return c;
  };
  for (let i = 0; i < k; i++) {
    await join();
    await until(() => all.every((c) => c.n === i + 2));
  }
  return { H, all, rooms, join, links };
}

async function party(k: number, config: Partial<Config> = {}, fleets = [FLEET_A, FLEET_B, FLEET_A, FLEET_B]) {
  const l = await lobby(k, config);
  l.H.start();
  await until(() => l.all.every((c) => c.state.s === 'placement'));
  await begin(l.all, fleets);
  return l;
}

async function begin(all: Controller[], fleets = [FLEET_A, FLEET_B, FLEET_A, FLEET_B]) {
  all.forEach((c, i) => c.setFleet(fleets[i]!));
  for (const c of all) await c.ready();
  await until(() => all.every((c) => c.state.s === 'battle'));
}

/**
 * Whoever is on turn fires: `winner` at ships, everyone else at water. Stops at the end, or when `stop` says so.
 * `all`: the players still in; `seats`: everyone by seat.
 */
async function playOut(all: Controller[], winner: Controller, stop: () => boolean = () => false, seats = all) {
  for (let guard = 0; guard < 1500; guard++) {
    const live = all.filter((c) => c.state.s === 'battle' || c.state.s === 'end');
    if (live.every((c) => c.state.s === 'end') || stop()) return;
    const me = live.find((c) => c.match!.phase === 'myTurn');
    if (!me) {
      await tick(1);
      continue;
    }
    const m = me.match!;
    const ships = seats[m.aim]!.fleet.flatMap((s, i) => shipCells(m.geo, s, i)!).filter((c) => !m.target.shot.has(c));
    const free = untargeted(m).filter((c) => !ships.includes(c));
    const pool = me === winner ? [...ships, ...free] : [...free, ...ships];
    expect(me.attack({ k: 'fire', cells: pool.slice(0, shotsAllowed(m)) })).toBe(true);
    await until(() => me.match?.phase !== 'awaitingAnswer');
  }
  throw new Error('game did not end');
}
const settled = (all: Controller[]) => until(() => all.every((c) => c.state.s === 'end' && c.state.verdict !== 'pending'));
const verdicts = (all: Controller[]) => all.map((c) => (c.state as { verdict: string }).verdict);

describe('3 and 4 players through a relaying host', () => {
  it('lobby: everyone learns their seat and the names; the host starts; a late player is turned away', async () => {
    const { H, all, rooms, join } = await lobby(2);
    expect(all.map((c) => c.seat)).toEqual([0, 1, 2]);
    expect(all.map((c) => c.state.s)).toEqual(['lobby-host', 'lobby-guest', 'lobby-guest']);
    expect(all.map((c) => [0, 1, 2].map((i) => c.who(i)))).toEqual([
      ['You', 'Bob', 'Player 3'],
      ['Ann', 'You', 'Player 3'],
      ['Ann', 'Bob', 'You'],
    ]);
    expect(all[2]!.players[0]!.id).toBe(H.me.id); // the host's id, from its HELLO
    all[1]!.start(); // only the host starts
    await tick();
    expect(H.state.s).toBe('lobby-host');
    H.start();
    await until(() => all.every((c) => c.state.s === 'placement'));
    expect(rooms[0]!.locked).toBe(true);
    expect(all.map((c) => c.config)).toEqual([H.config, H.config, H.config]);
    const late = await join();
    await until(() => late.state.s === 'notice');
    expect(late.state).toMatchObject({ kind: 'room-full', code: 4821 });
    expect(H.n).toBe(3);
  });

  it('lobby: a guest who leaves frees the seat; the fifth player is turned away; rules for two lock with a third', async () => {
    const { H, all, join } = await lobby(1, { turns: 2, items: true, pickups: true });
    expect(H.config.turns).toBe(2);
    const c = await join();
    await until(() => c.n === 3);
    expect(H.config.turns).toBe(1);
    all[1]!.leave();
    await until(() => H.n === 2 && c.seat === 1);
    expect([H.who(1), c.who(0), H.config.turns]).toEqual(['Player 3', 'Ann', 2].map((x, i) => (i === 0 ? 'Friend' : x)));
    const d = await join();
    const e = await join();
    await until(() => H.n === 4 && e.n === 4);
    const f = await join();
    await until(() => f.state.s === 'notice');
    expect([H.n, d.seat, e.seat]).toEqual([4, 2, 3]);
    H.start();
    await until(() => [H, c, d, e].every((x) => x.state.s === 'placement'));
    // Simultaneous became Salvo, which has no items.
    expect([c.config.turns, c.config.items]).toEqual([1, false]);
  });

  it.each([
    ['3 players, Classic', 2, {} as const],
    ['4 players, Classic with extra shot', 3, { extraShot: true } as const],
    ['3 players, Salvo', 2, { turns: 1 } as const],
    ['4 players, Russian', 3, { russian: true } as const],
  ])('%s: a whole game, every view agrees, all fleets verified; the rematch starts with the next seat', async (_, k, cfg) => {
    const { H, all } = await lobby(k, cfg);
    H.start();
    await until(() => all.every((c) => c.state.s === 'placement'));
    for (const c of all) await c.ready();
    await until(() => all.every((c) => c.state.s === 'battle'));
    const first = H.match!.first;
    expect(all.map((c) => c.match!.first)).toEqual(all.map(() => first));
    const w = all[1]!;
    await playOut(all, w);
    await settled(all);
    expect(verdicts(all)).toEqual(all.map(() => 'verified'));
    expect(all.map((c) => c.match!.winner)).toEqual(all.map((c) => (c === w ? 'me' : 'them')));
    // Every player holds the same record of every board.
    for (const c of all) expect(c.match!.boards.map((b) => sorted(b.shot))).toEqual(H.match!.boards.map((b) => sorted(b.shot)));
    for (const c of all) expect(c.match!.out).toEqual(all.map((_, i) => (i === 1 ? 0 : 1)));
    expect(all.map((c) => c.me.log.map((g) => [g[1], g[2]]))).toEqual(all.map((c) => [[c === w ? 'me' : 'them', undefined]]));
    expect(H.score).toBe('');
    for (const c of all) c.rematch();
    await until(() => all.every((c) => c.state.s === 'placement'));
    expect(all.map((c) => c.config.seed)).toEqual(all.map(() => H.config.seed));
    for (const c of all) await c.ready();
    await until(() => all.every((c) => c.state.s === 'battle'));
    expect(all.map((c) => c.match!.first)).toEqual(all.map(() => (first + 1) % all.length));
  });

  it('items: energy per player; a sonar on one board is seen by all', async () => {
    const { all } = await party(2, { items: true });
    const on = all.find((c) => c.match!.phase === 'myTurn')!;
    const m = on.match!;
    all.forEach((c) => (c.match!.energy[m.me] = 6));
    const at = m.aim;
    expect(on.attack({ k: 'item', item: 0, a: 11, b: 0 })).toBe(true);
    await until(() => all.every((c) => c.match!.turn !== m.me));
    expect(all.map((c) => c.match!.boards[at]!.sonar.length)).toEqual([1, 1, 1]);
    expect(all.map((c) => c.match!.energy[m.me])).toEqual([3, 3, 3]);
    expect(all.find((c) => c !== on && c.seat !== at)!.lastResult).toBe(`${all[at]!.who(m.me)} used sonar`.replace('You', on.me.name || 'Player 3'));
  });

  it('result lines name the players', async () => {
    const { all } = await party(2);
    const on = all.find((c) => c.match!.phase === 'myTurn')!;
    const at = on.match!.aim;
    const by = on.seat;
    const cell = shipCells(G10, all[at]!.fleet[0]!, 0)![0]!;
    on.attack(fire(cell));
    await until(() => all.every((c) => c.match!.turn !== by));
    const third = all.find((c) => c.seat !== by && c.seat !== at)!;
    const name = (c: Controller, i: number) => c.who(i);
    const A = cell === 0 ? 'A1' : 'J1';
    expect(on.lastResult).toBe(`You fired at ${name(on, at)}'s ${A}: hit`);
    expect(all[at]!.lastResult).toBe(`${name(all[at]!, by)} fired at your ${A}: hit`);
    expect(third.lastResult).toBe(`${name(third, by)} fired at ${name(third, at)}'s ${A}: hit`);
  });

  it('a guest leaves mid-battle: the others play on to a verified end', async () => {
    const { all } = await party(3);
    const [H, B, C, D] = all as [Controller, Controller, Controller, Controller];
    await playOut(all, H, () => H.match!.stats[0]!.shots > 2);
    C.leave();
    const rest = [H, B, D];
    await until(() => rest.every((c) => c.match!.out[2] === 2));
    expect(rest.map((c) => c.lastResult)).toEqual(['Player 3 left', 'Player 3 left', 'Player 3 left']);
    expect(C.me.log.map((g) => g[1])).toEqual(['them']); // leaving a battle is a loss
    await playOut(rest, H, undefined, all);
    await settled(rest);
    expect(verdicts(rest)).toEqual(['verified', 'verified', 'verified']);
    expect(rest.map((c) => c.match!.winner)).toEqual(['me', 'them', 'them']);
    expect(H.match!.out).toEqual([0, 1, 2, 1]);
    // The rematch goes on without the seat that left.
    for (const c of rest) c.rematch();
    await until(() => rest.every((c) => c.state.s === 'placement'));
    for (const c of rest) await c.ready();
    await until(() => rest.every((c) => c.state.s === 'battle'));
    expect(rest.map((c) => c.match!.out)).toEqual(rest.map(() => [0, 0, 2, 0]));
    await playOut(rest, B, undefined, all);
    await settled(rest);
    expect(rest.map((c) => c.match!.winner)).toEqual(['them', 'me', 'them']);
  });

  it("a guest's link dies while it is their turn: the host tells the others and the turn moves on", async () => {
    const { all, links } = await party(2);
    const [H, B, C] = all as [Controller, Controller, Controller];
    await until(() => all.some((c) => c.match!.phase === 'myTurn'));
    // Bring the turn to seat 2.
    await playOut(all, H, () => H.match!.turn === 2 && !H.match!.open);
    await until(() => all.every((c) => c.match!.turn === 2));
    links[1]!.end('closed');
    await until(() => H.match!.out[2] === 2 && B.match!.out[2] === 2);
    expect([H.match!.turn, B.match!.turn]).toEqual([0, 0]);
    expect(C.state).toMatchObject({ s: 'notice', kind: 'host-left' });
    expect(C.me.log).toEqual([]);
  });

  it('the last opponent leaving ends the game as a forfeit win', async () => {
    const { all } = await party(2);
    const [H, B, C] = all as [Controller, Controller, Controller];
    B.leave();
    await until(() => C.match?.out[1] === 2);
    C.leave();
    await until(() => H.state.s === 'notice');
    expect(H.state).toMatchObject({ kind: 'left', detail: 'battle' });
    expect(H.me.log.map((g) => [g[1], g[6]])).toEqual([['me', 1]]);
  });

  it('the host leaves: the game ends for everyone, nobody wins', async () => {
    const { all } = await party(2);
    const [H, B, C] = all as [Controller, Controller, Controller];
    H.leave();
    await until(() => B.state.s === 'notice' && C.state.s === 'notice');
    expect([B.state, C.state]).toMatchObject([{ kind: 'host-left' }, { kind: 'host-left' }]);
    expect([B.me.log, C.me.log]).toEqual([[], []]);
  });

  it('the host can remove a player everyone is waiting for', async () => {
    const { all } = await party(2);
    const [H, B, C] = all as [Controller, Controller, Controller];
    await playOut(all, H, () => H.match!.turn === 1 && !H.match!.open);
    B.kick(); // only the host
    C.kick();
    await tick();
    expect(H.match!.out).toEqual([0, 0, 0]);
    H.kick();
    await until(() => C.match!.out[1] === 2 && B.state.s === 'notice');
    expect([H.lastResult, C.lastResult]).toEqual(['Bob was removed', 'Bob left']);
    expect(H.match!.turn).toBe(2);
  });

  it('an illegal move removes that player for everyone, and the game goes on', async () => {
    const { all } = await party(3);
    const [H, B, C, D] = all as [Controller, Controller, Controller, Controller];
    await playOut(all, H, () => H.match!.turn === 2 && !H.match!.open);
    await until(() => all.every((c) => c.match!.turn === 2));
    // Seat 2 fires two shots in a one-shot game.
    (C as unknown as { send(m: Msg): void }).send({ t: 'fire', cells: [1, 2], at: 0 });
    const rest = [H, B, D];
    await until(() => rest.every((c) => c.match!.out[2] === 2));
    expect(H.lastResult).toBe('Player 3 was removed: they fired 2 shots, expected 1');
    expect(rest.map((c) => c.match!.turn)).toEqual([3, 3, 3]);
    await playOut(rest, D, undefined, all);
    await settled(rest);
    expect(verdicts(rest)).toEqual(['verified', 'verified', 'verified']);
  });

  it('a wrong answer that survives to the end fails verification in every view', async () => {
    const { all } = await party(2);
    const [H, B, C] = all as [Controller, Controller, Controller];
    // Seat 2 answers "miss" for A1, where its carrier is, and goes on to win:
    // both losers replay its answers against the fleet it reveals.
    const cell = cellsOf(FLEET_A)[0]!;
    lie(C, cell);
    await playOut(all, C, () => H.match!.phase === 'myTurn');
    H.aimAt(2);
    H.attack(fire(cell));
    await until(() => H.match!.phase !== 'awaitingAnswer');
    expect(H.lastResult).toBe("You fired at Player 3's A1: miss");
    await playOut(all, C);
    await settled(all);
    expect(verdicts(all)).toEqual(['cheat', 'cheat', 'verified']);
    expect((H.state as { reason: string }).reason).toBe('Player 3: Cheating detected: they reported a miss at A1 but a ship was there');
    expect((B.state as { reason: string }).reason).toBe((H.state as { reason: string }).reason);
  });

  it('a guest who leaves during placement is left out; the game starts with the rest', async () => {
    const { H, all } = await lobby(3);
    H.start();
    await until(() => all.every((c) => c.state.s === 'placement'));
    const [, B, C, D] = all as [Controller, Controller, Controller, Controller];
    await H.ready();
    await B.ready();
    await D.ready();
    await tick();
    expect(H.state.s).toBe('placement');
    C.leave();
    const rest = [H, B, D];
    await until(() => rest.every((c) => c.state.s === 'battle'));
    expect(rest.map((c) => c.match!.out)).toEqual(rest.map(() => [0, 0, 2, 0]));
    expect(new Set(rest.map((c) => c.match!.turn)).size).toBe(1);
    expect(H.match!.out[H.match!.turn]).toBe(0);
  });

  it('two players through a code still play as before: the host starts, the score counts the series', async () => {
    const { H, all } = await lobby(1, { turns: 2 });
    const G = all[1]!;
    expect([H.who(1), G.who(0)]).toEqual(['Bob', 'Ann']);
    H.start();
    await until(() => all.every((c) => c.state.s === 'placement'));
    expect(G.config.turns).toBe(2);
    await begin(all, [FLEET_A, FLEET_B]);
    expect(H.match!.n).toBe(2);
    G.leave();
    await until(() => H.state.s === 'notice');
    expect(H.state).toMatchObject({ kind: 'left', detail: 'battle' });
    expect(H.me.log.map((g) => g[2])).toEqual([G.me.id]);
  });
});
