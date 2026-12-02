import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { bs, codeGame, fleetCells, overflow, player, stateKind, type Fleet } from './util';

// 3 and 4 players over the matchmaking network: every guest connects to the host, which relays.
test.use({ trace: 'off' });

async function online(): Promise<boolean> {
  return new Promise((res) => {
    try {
      const ws = new WebSocket('wss://tracker.openwebtorrent.com');
      const t = setTimeout(() => (ws.close(), res(false)), 5000);
      ws.onopen = () => (clearTimeout(t), ws.close(), res(true));
      ws.onerror = () => (clearTimeout(t), res(false));
    } catch {
      res(false);
    }
  });
}

/** No serious accessibility violations on the page. */
async function axe(p: Page, where: string): Promise<void> {
  const r = await new AxeBuilder({ page: p }).analyze();
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(bad.map((v) => `${where}: ${v.id} ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`)).toEqual([]);
}

type M = { phase: string; aim: number; me: number; turn: number; out: number[]; target: { shot: Set<number> }; boards: { shot: Set<number> }[] };
const match = <T>(p: Page, f: (m: M) => T): Promise<T> => p.evaluate((src) => new Function('m', `return (${src})(m)`)((window as unknown as { __bs: { state(): { match: M } } }).__bs.state().match), f.toString());
const named = async (p: Page, name: string) => {
  await p.goto('./');
  await p.fill('#name', name);
};
const ready = async (ps: Page[]) => {
  for (const p of ps) await p.click('#ready');
  for (const p of ps) await expect(p.locator('.battle')).toBeVisible();
};

/** Whoever is on turn clicks a square on the board in front of them: `winner` a ship, the others water. */
async function playOut(ps: Page[], winner: Page, stop: () => Promise<boolean> = async () => false): Promise<void> {
  const fleets = await Promise.all(ps.map(async (p) => fleetCells(await bs<Fleet>(p, 'myFleet'))));
  for (let guard = 0; guard < 400; guard++) {
    const kinds = await Promise.all(ps.map(stateKind));
    if (kinds.every((k) => k !== 'battle') || (await stop())) return;
    const live = ps.filter((_, i) => kinds[i] === 'battle');
    const turns = await Promise.all(live.map((p) => match(p, (m) => m.phase === 'myTurn')));
    const p = live[turns.indexOf(true)];
    if (!p) {
      await ps[0]!.waitForTimeout(15);
      continue;
    }
    const { aim, shot } = await match(p, (m) => ({ aim: m.aim, shot: [...m.target.shot] }));
    const ships = fleets[aim]!.filter((c) => !shot.includes(c));
    const water = Array.from({ length: 100 }, (_, i) => i).filter((c) => !shot.includes(c) && !fleets[aim]!.includes(c));
    await p.locator(`.a-target .cell[data-i="${(p === winner ? [...ships, ...water] : [...water, ...ships])[0]}"]`).click();
    await expect.poll(() => match(p, (m) => m.phase)).not.toBe('awaitingAnswer');
  }
  throw new Error('game did not end');
}

test.describe('@net 3 and 4 players', () => {
  test.beforeAll(async () => {
    test.skip(!(await online()), 'no internet: tracker unreachable');
  });

  test('three players: lobby, a whole game with tabs, verified fleets, rematch', async ({ browser }) => {
    test.setTimeout(240_000);
    const [A, B, C] = [await player(browser), await player(browser), await player(browser, { viewport: { width: 390, height: 844 } })];
    await named(A, 'Ann');
    await named(B, 'Bob');
    await named(C, 'Cy');
    // The lobby: who is in, and rules for two players locked.
    await A.click('#create');
    const code = (await A.locator('#room-code').textContent())!;
    await B.goto('./#' + code);
    await expect(A.locator('#roster')).toHaveText('In the game You, Bob', { timeout: 30000 });
    await expect(A.getByRole('radio', { name: 'Simultaneous' })).toBeEnabled();
    await C.goto('./#' + code);
    await expect(A.locator('#roster')).toHaveText('In the game You, Bob, Cy', { timeout: 30000 });
    await expect(C.locator('#roster')).toHaveText('In the game Ann, Bob, You', { timeout: 30000 });
    await expect(A.getByRole('radio', { name: 'Simultaneous' })).toBeDisabled();
    await axe(A, 'host lobby');
    await axe(C, 'guest lobby');
    await A.click('#start');
    for (const p of [A, B, C]) await expect(p.locator('.placement')).toBeVisible({ timeout: 30000 });
    await expect(A.locator('.meta')).toContainText('One shot');
    await ready([A, B, C]);
    const ps = [A, B, C];
    // Everyone sees the same seat on turn, and a tab per opponent.
    const turn = await match(A, (m) => m.turn);
    expect(await Promise.all(ps.map((p) => match(p, (m) => m.turn)))).toEqual([turn, turn, turn]);
    await expect(A.locator('.who label')).toHaveText([/Bob · 5/, /Cy · 5/]);
    await expect(C.locator('.who label')).toHaveText([/Ann · 5/, /Bob · 5/]);
    expect((await overflow(C)).scroll).toBe(0);
    await axe(A, 'battle');
    await axe(C, 'battle on a phone');
    // A tab switches the board in front of me; my shot lands on that player.
    const on = ps[turn]!;
    const other = (turn + 2) % 3;
    await on.locator('.who label').filter({ hasText: ['Ann', 'Bob', 'Cy'][other]! }).click();
    expect(await match(on, (m) => m.aim)).toBe(other);
    await on.locator('.a-target .cell[data-i="99"]').click();
    await expect.poll(() => Promise.all(ps.map((p) => match(p, (m) => m.boards.map((b) => b.shot.size).join())))).toEqual(Array(3).fill([0, 1, 2].map((i) => +(i === other)).join()));
    await expect(ps[(turn + 1) % 3]!.locator('.strip-sub')).toContainText(/fired at .*J10: (hit|miss)/);
    // Bob sinks both other fleets.
    await playOut(ps, B);
    for (const p of ps) await expect(p.locator('#verdict')).toHaveText('Fleets verified', { timeout: 15000 });
    await expect(A.locator('#result')).toHaveText('Bob won');
    await expect(B.locator('#result')).toHaveText('You won');
    await expect(C.locator('#result')).toHaveText('Bob won');
    expect((await overflow(C)).scroll).toBe(0);
    // The end screen shows every fleet: the loser can look at the winner's.
    await C.locator('.who label').filter({ hasText: 'Bob' }).click();
    await expect(C.locator('.end-boards .reveal').first()).toBeVisible();
    await axe(C, 'end');
    for (const p of ps) await p.click('#rematch');
    for (const p of ps) await expect(p.locator('.placement')).toBeVisible();
  });

  test('four players: one leaves mid-game, the host leaves at the end', async ({ browser }) => {
    test.setTimeout(240_000);
    const ps = [await player(browser), await player(browser), await player(browser), await player(browser)];
    const [A, B, C, D] = ps as [Page, Page, Page, Page];
    await codeGame(A, [B, C, D]);
    await expect(A.locator('#start')).toBeHidden();
    await ready(ps);
    await expect(A.locator('.who label')).toHaveCount(3);
    await playOut(ps, A, async () => (await match(A, (m) => m.boards[1]!.shot.size)) > 1);
    // Player 3 leaves: the tab goes, the others carry on.
    await C.click('#leave');
    await C.click('#leave-yes');
    for (const p of [A, B, D]) await expect.poll(() => match(p, (m) => m.out[2])).toBe(2);
    await expect(A.locator('.who label')).toHaveCount(2);
    await expect(B.locator('.strip-sub')).toContainText('Player 3 left');
    await playOut(ps, A, async () => (await match(A, (m) => m.out[1])) === 1);
    // Player 2 is out and watches.
    await expect(B.locator('.strip-main')).toContainText('Watching');
    await playOut(ps, A);
    await expect(D.locator('#result')).toHaveText('Player 1 won');
    await A.click('#leave');
    await expect(D.locator('#rematch-note')).toHaveText('The host left.');
  });
});
