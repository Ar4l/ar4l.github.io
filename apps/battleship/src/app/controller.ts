import { cellName as name } from '../game/board';
import { bytesEqual, commitBoard, commitCoin, randomBytes } from '../game/commit';
import { applyAnswer, createMatch, drop, legalAttack, localAttack, remoteAttack, shotsAllowed, untargeted, type Match } from '../game/engine';
import { ITEMS } from '../game/items';
import { cryptoRng, randomFleet } from '../game/random';
import { DEFAULT_CONFIG, fleetLegal, geoOf, normConfig } from '../game/rules';
import type { Answer, Attack, Config, Fleet, Geo, Rng } from '../game/types';
import { verifyOpponent } from '../game/verify';
import { PROTO_VERSION, decode, encode, type Msg } from '../proto/codec';
import type { RoomEvents } from '../net/room';
import type { Transport } from '../net/transport';
import type { AppState, NoticeKind } from './state';
import { load, save, type Game, type Outcome, type Peer, type Stats } from './stats';

export type Sfx = 'miss' | 'hit' | 'sunk' | 'turn';

/** Network entry points, injected so tests can run without WebRTC. */
export interface NetDeps {
  openRoom?: typeof import('../net/room').openRoom;
  randomCode?: () => number;
  /** The direct-link fallback, loaded on demand. */
  direct?: () => Promise<typeof import('../net/direct')>;
}

type Battle = Extract<AppState, { s: 'battle' }>;
const UNVERIFIED = 'Opponent left before revealing their fleet — result not verified.';
const BYE = encode({ t: 'bye' });
const NO_REVEAL = "Opponent didn't reveal their fleet — result not verified.";
const doc = typeof document !== 'undefined' ? document : null;

export class Controller {
  state: AppState = { s: 'home' };
  config: Config = { ...DEFAULT_CONFIG };
  /** The user's own picks; config is these plus what they imply, so implied rules don't stick. */
  private picked: Config = { ...DEFAULT_CONFIG };
  role: 'host' | 'guest' = 'host';
  fleet: Fleet;
  /** Salvo selection on the target board. */
  sel: number[] = [];
  /** Prefire: shots queued during their turn, in order, fired as my turn starts (see prefire). */
  queue: number[] = [];
  /** Prefire in Items mode: an aimed item, fired before the queued shots. */
  qItem: Attack | null = null;
  /** Most recent result, for the status strip. */
  lastResult = '';
  /** Cells to animate on next render. */
  fx: { target: number[]; own: number[] } = { target: [], own: [] };
  deadline = 0;
  rng: Rng = cryptoRng;
  onSfx: (s: Sfx) => void = () => {};
  onAnnounce: (text: string) => void = () => {};

  /** Room, direct connection and tab listener cleanups (used by net/direct too). */
  closers: (() => void)[] = [];
  /** Direct host: apply a pasted reply. */
  accept: ((a: string) => void) | null = null;
  private ls = new Set<() => void>();
  /** Everyone in the game by seat (the host is seat 0), and my seat. A guest knows only the host's id. */
  players: Peer[] = [];
  seat = 0;
  /** Seats that left after the game started. They stay empty until everyone goes home. */
  gone: number[] = [];
  /** A guest's one link, to the host; the host's links to its guests, by seat (none at 0). */
  private links: (Transport | null)[] = [];
  /** A direct link (two players): the game starts as soon as it opens. A code game waits for the host's Start. */
  private auto = true;
  /** Host: stop taking players (net/room). */
  private lock?: () => void;
  /** Counts teardowns, so a link's timers can tell they are stale. */
  private gen = 0;
  private timers: Record<string, number> = {};
  private gameNo = 0;
  /** The seat that started the last game. */
  private first = 0;
  private salt: Uint8Array = new Uint8Array(16);
  private nonce: Uint8Array = new Uint8Array(16);
  /** By seat: board and coin commits, revealed coin nonces. */
  private commits: Uint8Array[] = [];
  private coins: Uint8Array[] = [];
  private nonces: Uint8Array[] = [];
  /** By seat: READY received (placement), wants a rematch (end). */
  private ok: boolean[] = [];
  private sentCoin = false;
  private revealed = false;
  lastCode = 0;
  private readying = false;
  /** My answer to their latest attack (simultaneous: shown when the round settles). */
  private answered: Answer | null = null;
  private timedOut = false;
  /** The link to the opponent dropped and may come back. */
  lost = false;
  /** When the page was last hidden, when it last came back, and when a frame last arrived (ms). */
  private hiddenAt = 0;
  private shownAt = 0;
  private heard = 0;
  // Declared only, so no field initialisers ship.
  /** This device's stats (see stats.ts). */
  declare me: Stats;
  /** Games on this connection, by winner (set in attach). */
  declare series: Record<Outcome, number>;
  /** This game's entry in the stats log, once counted. */
  declare private logged: Game | null;

  constructor(private net: NetDeps = {}) {
    this.fleet = randomFleet(this.geo, this.rng);
    this.me = load();
  }

  get n(): number {
    return this.players.length;
  }
  /** Two players: the opponent, from their HELLO. */
  get peer(): Peer | undefined {
    return this.n > 2 ? undefined : this.players[1 - this.seat];
  }
  /** A player's name: "You", the name they gave, or "Friend" ("Player 3" with 3 or 4 players). */
  who(i: number): string {
    return i === this.seat ? 'You' : this.players[i]?.name || (this.n > 2 ? 'Player ' + (i + 1) : 'Friend');
  }

  /** Two players: "You 3 – 2 Sam" once a game on this connection has finished (draws count in neither), else ''. */
  get score(): string {
    const { me, them, draw } = this.series;
    return this.n < 3 && me + them + draw ? `You ${me} – ${them} ${this.who(1 - this.seat)}` : '';
  }

  /**
   * Count the game being played, once: in the series and in the stats log. The
   * only second call is a cheat verdict after the end, which turns it into a win.
   */
  private tally(o: Outcome, forfeit = 0): void {
    const g = this.logged;
    if (g?.[1] === 'me') return;
    if (g) {
      this.series[g[1]]--;
      g[1] = o;
    } else {
      const st = this.match!.stats[this.seat]!;
      (this.me = load(this.me)).log.push((this.logged = [Date.now(), o, this.peer?.id, this.peer?.name, st.hits, st.shots, forfeit] as Game));
    }
    this.series[o]++;
    save(this.me);
  }

  /** Board size, fleet and islands of the current config (placement uses this; a match has its own m.geo). */
  get geo(): Geo {
    return geoOf(this.config);
  }

  subscribe(f: () => void): void {
    this.ls.add(f);
  }
  emit(): void {
    this.ls.forEach((f) => f());
  }
  set(s: AppState): void {
    this.state = s;
    this.emit();
  }
  /** Patch the current state if it is still of kind `s`. */
  patch(s: AppState['s'], p: object): void {
    if (this.state.s === s) this.set({ ...this.state, ...p } as AppState);
  }
  /** Start (or with no `f`, cancel) a named timer. */
  private timer(name: string, ms = 0, f?: () => void): void {
    clearTimeout(this.timers[name]);
    if (f) this.timers[name] = setTimeout(f, ms) as unknown as number;
  }
  /** To the host, or as the host to every guest. */
  private send(m: Msg): void {
    const u8 = encode(m);
    this.links.forEach((l) => l?.send(u8));
  }
  get match(): Match | null {
    const s = this.state;
    return s.s === 'battle' || s.s === 'end' ? s.match : null;
  }

  // ---------- connection ----------

  /** Close every network resource and timer. */
  teardown(role = this.role): void {
    Object.values(this.timers).forEach(clearTimeout);
    this.timers = {};
    this.gen++;
    this.links = [];
    this.lock = undefined;
    this.closers.forEach((f) => f());
    this.closers = [];
    this.accept = null;
    this.deadline = 0;
    this.role = role;
    this.lost = false;
  }

  private room(role: 'host' | 'guest', code: number): void {
    const ev: RoomEvents = {
      transport: (t) => this.join(t),
      full: () => this.notice('room-full'),
      failed: () => this.notice('failed'),
      relaysDown: (relaysDown) => this.patch('lobby-host', { relaysDown }),
      slow: () => this.patch('lobby-guest', { slow: true }),
      code: (c) => this.patch('lobby-host', { code: (this.lastCode = c) }),
    };
    const r = this.net.openRoom!(role, code, ev);
    this.closers.push(r.leave);
    this.lock = r.lock;
  }

  /** Drop the current connection and start over as `role`. */
  private go(role: 'host' | 'guest', s: AppState, code = 0): void {
    this.teardown(role);
    this.begin(role, false);
    this.lastCode = code;
    this.set(s);
  }

  createGame(): void {
    if (!this.net.openRoom) return;
    const code = this.net.randomCode!();
    this.go('host', { s: 'lobby-host', code, relaysDown: false }, code);
    this.room('host', code);
  }

  joinCode(code: number): void {
    if (!this.net.openRoom) return;
    this.go('guest', { s: 'lobby-guest', code, slow: false }, code);
    this.room('guest', code);
  }

  /** Attach when the link opens; fail if it never does. */
  link(p: Promise<Transport>): void {
    const s = this.state.s;
    p.then(
      (t) => this.attach(t, this.role),
      () => this.state.s === s && this.notice('failed'),
    );
  }

  /** Direct-link fallback: the flows live in the lazy net/direct chunk. */
  async startDirectHost(): Promise<void> {
    this.go('host', { s: 'direct-host' });
    (await this.net.direct?.())?.host(this);
  }

  pasteAnswer(text: string): void {
    this.accept?.(text);
  }

  async openOffer(blob: string): Promise<void> {
    this.go('guest', { s: 'direct-guest' });
    (await this.net.direct?.())?.guest(this, blob);
  }

  async openAnswer(blob: string): Promise<void> {
    (await this.net.direct?.())?.forward(this, blob);
  }

  private hello(t: Transport): void {
    // id and name from my stats (encode() reads only those).
    t.send(encode({ ...this.me, t: 'hello', ver: PROTO_VERSION, role: this.role === 'host' ? 0 : 1 }));
  }

  /** A new connection: nobody but me yet. */
  private begin(role: 'host' | 'guest', auto: boolean): void {
    this.role = role;
    this.auto = auto;
    this.players = [this.me];
    this.seat = this.gameNo = 0;
    this.gone = [];
    this.series = { me: 0, them: 0, draw: 0 };
    this.links = role === 'host' ? [null] : [];
  }

  /** A direct link to the opponent is open: two players, and the game starts at once. */
  attach(t: Transport, role: 'host' | 'guest'): void {
    this.begin(role, true);
    this.join(t);
  }

  /** A channel is open: to the host, or as the host to one more guest (who takes a seat once their HELLO is in). */
  private join(t: Transport): void {
    const host = this.role === 'host';
    const gen = this.gen;
    let heard = false;
    if (!host) this.links = [t];
    this.closers.push(() => t.close());
    t.onmessage = (u8) => {
      heard = true;
      this.onFrame(u8, t);
    };
    t.onclose = () => this.closed(t);
    t.onstate = (up) => {
      this.lost = !up;
      this.emit();
    };
    // Each side creates channel 512 on its own schedule, and a message sent
    // before the other side has created it is dropped. Repeat HELLO until
    // anything arrives; give up if the two never get to know each other.
    const hello = () => {
      if (heard || gen !== this.gen) return;
      this.hello(t);
      setTimeout(hello, 250);
    };
    hello();
    setTimeout(() => {
      if (gen !== this.gen || (host ? this.links.includes(t) : this.n > 1)) return;
      // A host with a lobby keeps it and only lets this guest go.
      if (host && !this.auto) t.close();
      else this.notice('failed');
    }, 6000);
  }

  /** Host: tell every guest their seat and who is in. */
  private roster(): void {
    const names = this.players.map((p) => p.name);
    this.links.forEach((l, you) => l?.send(encode({ t: 'players', you, names })));
    // Rules for two players only switch off with a third player, and back on without.
    this.setConfig({});
  }

  /** Host: start the game with whoever has joined. */
  start(): void {
    if (this.role !== 'host' || this.gameNo || this.n < 2) return;
    this.lock?.();
    this.send({ t: 'config', config: this.hostConfig() });
    this.toPlacement();
  }

  notice(kind: NoticeKind, detail?: string): void {
    // They left mid-battle (detail 'battle'), or stalled and I stopped waiting: a forfeit win.
    if (kind === 'left' && detail) this.tally('me', 1);
    this.teardown();
    this.set({ s: 'notice', kind, code: this.lastCode || undefined, detail });
  }

  leave(): void {
    if (this.state.s === 'battle') this.tally('them');
    this.send({ t: 'bye' });
    this.teardown();
    this.lastCode = 0;
    this.set({ s: 'home' });
  }

  /** Back home; a guest gets their code pre-filled. */
  retry(): void {
    const code = this.role === 'guest' && this.lastCode;
    this.teardown();
    this.set({ s: 'home', code: code ? String(code) : undefined });
  }

  /** Stop waiting for a stalled opponent: forfeit win, unverified. With 3 or 4 players the game goes on without me. */
  leaveStalled(): void {
    if (this.state.s !== 'battle' || this.n > 2) return this.leave();
    this.send({ t: 'bye' });
    this.notice('left', 'stalled');
  }

  /**
   * The page was hidden or shown (main.ts). A phone that locks or switches apps
   * suspends the page and the link can die meanwhile: after 10 s away mid-game,
   * check it with a ping.
   */
  visibility(hidden: boolean): void {
    const now = Date.now();
    if (hidden) return void (this.hiddenAt = now);
    if (this.hiddenAt <= this.shownAt) return;
    this.shownAt = now;
    const s = this.state.s;
    if (now - this.hiddenAt < 10000 || (s !== 'placement' && s !== 'battle')) return;
    this.send({ t: 'ping' });
    // No answer: the link died while we were away. Tell the opponent in case it is only slow.
    // ICE can take a few seconds to recover on cellular.
    this.timer('ping', 6000, () => this.heard < now && (this.send({ t: 'bye' }), this.notice('away')));
  }

  /** The link to the host (or, with two players, to the opponent) is gone. `bye`: they left on purpose. */
  private peerGone(bye = false): void {
    const s = this.state;
    // The link died while this page was in the background or had just come back from it:
    // most likely we were the ones who dropped out, so don't claim a forfeit win.
    const away = !bye && (this.hiddenAt > this.shownAt || Date.now() - this.shownAt < 30000);
    // 3 or 4 players: the game ran through the host and ends for everyone, with no winner.
    const many = this.n - this.gone.length > 2;
    if (s.s !== 'end') return this.notice(away ? 'away' : many ? 'host-left' : 'left', s.s === 'battle' && !many ? 'battle' : undefined);
    this.teardown();
    this.set({ ...s, peerLeft: true, ...(s.verdict === 'pending' && { verdict: 'unverified', reason: UNVERIFIED }) });
  }

  /** A link closed without a BYE. */
  private closed(t: Transport): void {
    const seat = this.links.indexOf(t);
    if (seat < 0) return;
    if (seat) this.left(seat);
    else this.peerGone();
  }

  /** Is `has[seat]` set for every other player still in the game? Default: they sent READY (placement) or asked for a rematch (end). */
  private others(has: unknown[] = this.ok): boolean {
    return this.players.every((_, i) => i === this.seat || this.gone.includes(i) || has[i]);
  }

  /** Host: pass a frame from seat `from` on to the other guests, tagged with that seat. */
  private relay(from: number, u8: Uint8Array): void {
    this.links.forEach((l, i) => i !== from && l?.send(Uint8Array.of(240 + from, ...u8)));
  }

  /**
   * The player in seat `i` (never the host) left, lost the link or was removed (`why`).
   * Two players: that ends the game. More: the game goes on without them.
   */
  private left(i: number, bye = false, why = 'left'): void {
    const s = this.state;
    const l = this.links[i];
    if (this.role === 'host') {
      // The other guests hear it from the host, like a BYE of that guest.
      this.relay(i, BYE);
      l?.close();
      this.links[i] = null;
      // In the lobby the seats close up.
      if (!this.gameNo) {
        this.links.splice(i, 1);
        this.players.splice(i, 1);
        return this.roster();
      }
    }
    if (!this.gameNo || this.gone.includes(i)) return;
    this.gone.push(i);
    if (this.n - this.gone.length < 2) return this.peerGone(bye);
    if (s.s === 'placement') {
      s.ready.them = this.others();
      this.emit();
      this.maybeStart();
    } else if (s.s === 'battle') {
      drop(s.match, i);
      this.result(s, `${this.who(i)} ${why}`);
    } else if (s.s === 'end') {
      s.rematch.them = this.others();
      this.proven(s);
      if (s.rematch.me && s.rematch.them) this.toPlacement();
    }
  }

  /** Host, 3 or 4 players: remove the player everyone is waiting for. */
  kick(): void {
    const m = this.match;
    const i = m?.open?.at ?? m?.turn;
    if (i && this.state.s === 'battle' && this.role === 'host') this.left(i, false, 'was removed');
  }

  // ---------- settings / placement ----------

  setConfig(c: Partial<Config>): void {
    // The seed is drawn fresh in hostConfig() whenever the rules go out.
    this.config = normConfig((this.picked = { ...this.picked, ...c }), this.n > 2);
    this.emit();
  }

  /** Host: new islands for every game. */
  private hostConfig(): Config {
    return (this.config = { ...this.config, seed: this.rng(65536) });
  }

  setFleet(f: Fleet): void {
    // Not while ready() is hashing: the committed fleet must be the one played.
    if (this.state.s !== 'placement' || this.state.ready.me || this.readying) return;
    this.fleet = f;
    this.emit();
  }

  randomize(): void {
    this.setFleet(randomFleet(this.geo, this.rng));
  }

  private toPlacement(): void {
    this.timer('reveal');
    this.fleet = randomFleet(this.geo, this.rng);
    this.queue = [];
    this.qItem = null;
    this.commits = [];
    this.coins = [];
    this.nonces = [];
    this.ok = [];
    this.sentCoin = this.revealed = false;
    this.logged = null;
    this.sel = [];
    this.lastResult = '';
    this.gameNo++;
    this.set({ s: 'placement', ready: { me: false, them: false } });
  }

  async ready(): Promise<void> {
    const s = this.state;
    if (s.s !== 'placement' || s.ready.me || this.readying || !fleetLegal(this.geo, this.fleet)) return;
    this.readying = true;
    const salt = randomBytes(16);
    const nonce = randomBytes(16);
    const board = await commitBoard(salt, this.fleet, this.config);
    const coin = await commitCoin(nonce);
    this.readying = false;
    if (this.state !== s) return;
    this.salt = salt;
    this.nonce = nonce;
    s.ready.me = true;
    this.send({ t: 'ready', board, coin });
    this.emit();
    this.maybeStart();
  }

  private maybeStart(): void {
    const s = this.state;
    const n = this.n;
    const me = this.seat;
    if (s.s !== 'placement' || !s.ready.me || !s.ready.them) return;
    // Game 1: commit-reveal coin toss. Rematches: the next seat starts.
    let first = (this.first + 1) % n;
    if (this.gameNo === 1) {
      if (!this.sentCoin) this.send({ t: 'coin', nonce: (this.nonces[me] = this.nonce) });
      this.sentCoin = true;
      // A peer that sends READY but never reveals its coin would stall us here.
      if (this.players.some((_, i) => !this.gone.includes(i) && !this.nonces[i])) return this.timer('coin', 10000, () => this.state.s === 'placement' && this.notice('invalid-move'));
      this.timer('coin');
      // XOR of every nonce's first byte, mod the seats. Two players: even, the host starts.
      first = this.nonces.reduce((x, b) => x ^ b[0]!, 0) % n;
    }
    const match = createMatch(this.config, this.fleet, first, n, me, this.gone);
    first = this.first = match.first;
    // Simultaneous: nobody goes first, both pick at once.
    const sim = this.config.turns > 1;
    const banner = sim ? 'Fire together' : first === me ? 'You go first' : n > 2 ? this.who(first) + ' goes first' : 'They go first';
    this.fx = { target: [], own: [] };
    this.set({ s: 'battle', match, banner });
    this.onAnnounce((this.gameNo === 1 && !sim ? 'Coin toss: ' + banner.toLowerCase() : banner) + '.');
    this.timer('banner', 1200, () => this.patch('battle', { banner: undefined }));
    this.turnStarted();
  }

  // ---------- battle ----------

  /** Salvo: toggle a cell in the selection. */
  toggleSel(cell: number): void {
    const m = this.match;
    if (!m || m.phase !== 'myTurn' || m.target.shot.has(cell)) return;
    const i = this.sel.indexOf(cell);
    if (i >= 0) this.sel.splice(i, 1);
    else if (this.sel.length < shotsAllowed(m)) this.sel.push(cell);
    this.emit();
  }
  clearSel(): void {
    this.sel = [];
    this.emit();
  }

  /** 3 or 4 players: look at (and attack) the board of seat `i`. During a battle, only one still playing. */
  aimAt(i: number): void {
    const s = this.state;
    const m = this.match;
    if (!m || m.pending || i === m.me || (s.s === 'battle' && m.out[i])) return;
    m.aim = i;
    this.clearSel();
  }

  /** How many shots prefire may queue: Salvo, the shots I'll have; else 5, fired one per shot I get. */
  prefireMax(m: Match): number {
    return m.config.turns ? shotsAllowed(m) : 5;
  }

  /**
   * Prefire, during their turn: toggle a queued shot (normal shots only). When
   * the queue is full a new pick is ignored.
   * Purely local: nothing is sent until my turn starts. Two players only.
   */
  prefire(cell: number): void {
    const m = this.match;
    if (!m || m.n > 2 || m.phase !== 'theirTurn' || !(cell >= 0 && cell < m.geo.n ** 2) || m.target.shot.has(cell)) return;
    const q = this.queue;
    const i = q.indexOf(cell);
    const max = this.prefireMax(m);
    if (i >= 0) q.splice(i, 1);
    else if (q.length < max) q.push(cell);
    this.emit();
  }

  /** Prefire an aimed item during their turn (null: drop it). Purely local too. */
  prefireItem(a: Attack | null): void {
    if (this.match?.phase === 'theirTurn' && this.n < 3) this.qItem = a;
    this.emit();
  }

  /** My turn started with a queue: after 300 ms (the UI says "Firing E4"), fire it. A queued item goes first, or is skipped if I can't use it now. */
  private firePrefire(m: Match): void {
    const it = this.qItem;
    if (it?.k === 'item' && legalAttack(m, it)) {
      this.lastResult = `Skipped ${ITEMS[it.item]!.name}`;
      this.qItem = null;
      this.onAnnounce(this.lastResult);
      this.emit();
    }
    const salvo = !!m.config.turns;
    const n = shotsAllowed(m);
    // Drop cells fired at meanwhile and shots I no longer have.
    this.queue = this.queue.filter((c) => !m.target.shot.has(c)).slice(0, salvo ? n : 5);
    if (salvo && this.queue.length < n) {
      // Not enough for the salvo: they become the selection.
      this.sel = this.queue;
      this.queue = [];
      return;
    }
    if (!this.queue.length && !this.qItem) return;
    this.timer('prefire', 300, () => {
      if (this.match !== m || m.phase !== 'myTurn') return;
      if (this.qItem) return void this.attack(this.qItem, true);
      const cells = salvo ? this.queue.splice(0) : this.queue.splice(0, 1);
      this.attack({ k: 'fire', cells }, true);
    });
  }
  clearPrefire(): void {
    this.queue = [];
    this.qItem = null;
    this.emit();
  }

  /** Take my turn. A shot of my own only takes its cell out of the prefire queue; an item clears it. */
  attack(a: Attack, queued = false): boolean {
    const s = this.state;
    if (s.s !== 'battle' || s.match.phase !== 'myTurn') return false;
    try {
      localAttack(s.match, a);
    } catch {
      return false;
    }
    if (!queued) this.queue = a.k === 'fire' ? this.queue.filter((c) => !a.cells.includes(c)) : [];
    this.qItem = null;
    this.timer('prefire');
    this.sel = [];
    this.timer('turn');
    this.deadline = 0;
    // 3 or 4 players: say whose board.
    const at = this.n > 2 ? s.match.aim : undefined;
    this.send(a.k === 'fire' ? { t: 'fire', cells: a.cells, at } : { t: 'use', item: a.item, a: a.a, b: a.b, at });
    // Simultaneous: they may still be picking, so allow their turn timer (none: they may think as long as they like).
    const secs = this.config.timer * 1000;
    if (s.match.config.turns < 2 || secs) this.timer('stall', s.match.config.turns < 2 ? 30000 : secs + 15000, () => this.stalled('awaitingAnswer'));
    this.emit();
    return true;
  }

  fireSalvo(): boolean {
    const m = this.match;
    return !!m && this.sel.length === shotsAllowed(m) && this.attack({ k: 'fire', cells: this.sel.slice() });
  }

  private stalled(phase: Match['phase']): void {
    if (this.match?.phase === phase) this.patch('battle', { stalled: true });
  }

  private turnStarted(): void {
    const m = this.match;
    if (!m) return;
    const secs = this.config.timer * 1000;
    const mine = m.phase === 'myTurn';
    this.timer('turn');
    this.timer('stall');
    if (doc) doc.title = mine ? 'Your turn · Battleship' : 'Battleship';
    if (mine) this.onSfx('turn');
    if (mine) this.firePrefire(m);
    // 3 or 4 players without a turn timer: after 90 s of someone's turn the host may remove them.
    if (!secs) return mine || m.n < 3 ? undefined : this.timer('stall', 90000, () => this.stalled('theirTurn'));
    this.deadline = Date.now() + secs;
    if (mine) this.timer('turn', secs, () => this.autoAct());
    else this.timer('stall', secs + 15000, () => this.stalled('theirTurn'));
  }

  /** Turn timer ran out: fire randomly (Salvo fills the remaining selection). */
  autoAct(): void {
    const m = this.match;
    if (!m || m.phase !== 'myTurn') return;
    const cells = m.config.turns ? this.sel.slice() : [];
    const free = untargeted(m).filter((c) => !cells.includes(c));
    while (cells.length < shotsAllowed(m) && free.length) cells.push(free.splice(this.rng(free.length), 1)[0]!);
    this.timedOut = this.attack({ k: 'fire', cells });
  }

  /** What `by`'s attack on `at`'s board did, e.g. "You fired at C7: hit" or (3 or 4 players) "Sam sank Kim's Cruiser". */
  private describe(a: Answer, by: number, at: number): string {
    const m = this.match!;
    const g = m.geo;
    const mine = by === m.me;
    const many = m.n > 2;
    const who = mine ? 'You' : many ? this.who(by) : 'They';
    const whose = at === m.me ? 'your' : many ? this.who(at) + "'s" : 'their';
    const on = many ? whose + ' ' : '';
    if (a.k === 'sonar') return mine ? `Sonar: ${a.count} ship cell${a.count === 1 ? '' : 's'}` : who + ' used sonar';
    const e = a.entries;
    const sunk = e.filter((x) => x.code > 1).map((x) => g.names[x.code - 2]);
    // The last ship of 3 or 4 players' fleets: they are out, the game goes on.
    if (sunk.length) return `${who} sank ${whose} ${sunk.join(' and ')}` + (m.out[at] && !m.winner ? (at === m.me ? ' · You are out' : ` · ${this.who(at)} is out`) : '');
    if (!e.length) return `${mine ? 'Your' : many ? who + "'s" : 'Their'} torpedo ran clean`;
    const hits = e.filter((x) => x.code).map((x) => name(x.cell, g.n));
    if (e.length === 1) return `${who} fired at ${on}${name(e[0]!.cell, g.n)}: ${hits.length ? 'hit' : 'miss'}`;
    return hits.length ? `${who} hit ${on}${hits.join(', ')}` : `${who} missed all ${e.length}`;
  }

  private onFrame(u8: Uint8Array, t: Transport): void {
    const host = this.role === 'host';
    // The sender's seat. A guest's frames reach the other guests through the host, tagged 240 + seat.
    let from = host ? this.links.indexOf(t) : 0;
    if (!host && u8[0]! > 239) {
      from = u8[0]! - 240;
      u8 = u8.subarray(1);
    }
    const m = decode(u8);
    const s = this.state;
    if (!m) return s.s === 'battle' && from >= 0 ? this.cheat('they sent an invalid message', from) : undefined;
    this.heard = Date.now();
    if (m.t === 'ping') return t.send(encode({ t: 'pong' }));
    if (m.t === 'hello') {
      if (m.ver !== PROTO_VERSION) return host && !this.auto ? t.close() : this.notice('version');
      // The guest answers every HELLO, so the host hears one even if the guest's own were dropped.
      if (!host) {
        if (this.n < 2) this.players = [m];
        return this.hello(t);
      }
      // A new guest takes the next seat, unless the game has started or is full.
      if (from >= 0) return;
      if (this.gameNo || this.n > 3) return t.send(BYE), t.close();
      this.links.push(t);
      this.players.push(m);
      // Once more, in case the guest only heard HELLOs sent before its channel was up.
      this.hello(t);
      this.roster();
      return this.auto ? this.start() : undefined;
    }
    if (from < 0 || from >= this.n || m.t === 'pong') return;
    // The host passes a guest's frame on to the other guests, then acts on it itself.
    if (host) this.relay(from, u8);
    switch (m.t) {
      case 'players':
        if (host || from || this.gameNo) return;
        // Only the host's id is known: it came with their HELLO.
        this.players = m.names.map((name, i) => ({ id: i ? '' : this.players[0]!.id, name }));
        this.seat = m.you;
        return this.emit();
      case 'config':
        if (!host && !from && !this.gameNo) {
          this.config = this.picked = m.config;
          this.toPlacement();
        }
        return;
      case 'ready':
        if (s.s !== 'placement' || this.ok[from]) return;
        this.commits[from] = m.board;
        this.coins[from] = m.coin;
        this.ok[from] = true;
        s.ready.them = this.others();
        this.emit();
        return this.maybeStart();
      case 'coin':
        if (s.s !== 'placement' || !this.coins[from] || this.nonces[from]) return;
        void commitCoin(m.nonce).then((c) => {
          const k = this.coins[from];
          if (!k || !bytesEqual(c, k)) return this.notice('invalid-move');
          this.nonces[from] = m.nonce;
          this.maybeStart();
        });
        return;
      case 'fire':
        return this.onAttack({ k: 'fire', cells: m.cells }, from, m.at);
      case 'use':
        return this.onAttack({ k: 'item', item: m.item, a: m.a, b: m.b }, from, m.at);
      case 'answer':
        return this.onAnswer({ k: 'cells', entries: m.entries }, from);
      case 'sonar':
        return this.onAnswer({ k: 'sonar', count: m.count }, from);
      case 'reveal':
        return void this.onReveal(m.salt, m.fleet, from);
      case 'verdict':
        return this.patch('end', { theirVerdict: m.ok });
      case 'rematch':
        if (s.s !== 'end') return;
        if (m.config && !host && !from) this.config = this.picked = m.config;
        this.ok[from] = true;
        s.rematch.them = this.others();
        return s.rematch.me && s.rematch.them ? this.toPlacement() : this.emit();
      case 'bye':
        if (from) return this.left(from, true);
        t.close();
        // Turned away before taking a seat: the game is full or has started.
        return this.n < 2 ? this.notice('room-full') : this.peerGone(true);
    }
  }

  /** Show what just happened and move on: the next turn, or the end of the game. */
  private result(s: Battle, text: string, a?: Answer): void {
    const p = s.match.phase;
    this.lastResult = text;
    if (a) this.onSfx(a.k === 'sonar' ? 'miss' : a.entries.some((e) => e.code > 1) ? 'sunk' : a.entries.some((e) => e.code) ? 'hit' : 'miss');
    if (p === 'over') return this.gameOver(text);
    this.set({ ...s, stalled: false, banner: undefined });
    this.onAnnounce(text + (p === 'myTurn' ? '. Your turn.' : '.'));
    this.turnStarted();
  }

  /**
   * Simultaneous: called after each half of a round. Until both are in, only the
   * "they're ready" state changes; then both boards and the result line update.
   */
  private settled(s: Battle): void {
    const m = s.match;
    const me = m.me;
    if (m.round.length || m.open) return this.emit();
    const mine = m.log[1 - me]!.at(-1)!.answer;
    this.fx = { target: m.target.last.slice(), own: m.own.last.slice() };
    this.result(s, `${this.timedOut ? "Time's up. " : ''}${this.describe(mine, me, 1 - me)} · ${this.describe(this.answered!, 1 - me, me)}`, mine);
    this.timedOut = false;
  }

  /** `by` attacks seat `at`. Two players: me. */
  private onAttack(a: Attack, by: number, at = this.n > 2 ? -1 : this.seat): void {
    const s = this.state;
    if (s.s !== 'battle') return;
    const m = s.match;
    const r = remoteAttack(m, a, by, at);
    if ('cheat' in r) return this.cheat(r.cheat, by);
    // Between two others: wait for the answer.
    if (!('answer' in r)) return this.emit();
    const w = (this.answered = r.answer);
    this.send(w.k === 'sonar' ? { t: 'sonar', count: w.count } : { t: 'answer', entries: w.entries });
    if (m.config.turns > 1) return this.settled(s);
    this.fx = { target: [], own: m.own.last.slice() };
    this.result(s, this.describe(w, by, at), w);
  }

  private onAnswer(a: Answer, from: number): void {
    const s = this.state;
    if (s.s !== 'battle') return;
    const m = s.match;
    const o = m.open;
    // Simultaneous: an open attack of mine, or a round still waiting for their half.
    if (o ? o.at !== from : m.phase !== 'awaitingAnswer') return this.cheat('they answered out of turn', from);
    const inv = m.inv[m.me]!;
    const held = inv.length;
    const b = m.boards[from]!;
    const pk = b.pick;
    const picks = [...pk];
    const shown = b === m.target;
    const mine = !o || o.by === m.me;
    const r = applyAnswer(m, a);
    if ('cheat' in r) return this.cheat(r.cheat, from);
    if (m.config.turns > 1) return this.settled(s);
    this.fx = { target: shown ? b.last.slice() : [], own: [] };
    const got = inv.length - held;
    // Pickups: squares shot with the hold full are lost; say so.
    const lost = picks.filter(([c]) => !pk.has(c))[got];
    const text = (mine && this.timedOut ? "Time's up. " : '') + this.describe(a, o!.by, from) + (got ? ' · Got ' + ITEMS[inv.at(-1)!]!.name : '') + (lost ? ` · Hold full, ${ITEMS[lost[1]]!.name} lost` : '');
    if (mine) this.timedOut = false;
    this.result(s, text, a);
  }

  // ---------- end of game ----------

  private toEnd(match: Match, verdict: 'pending' | 'cheat', reason?: string): void {
    for (const n of ['turn', 'stall', 'banner', 'prefire']) this.timer(n);
    this.deadline = 0;
    this.queue = [];
    this.qItem = null;
    match.phase = 'over';
    if (doc) doc.title = 'Battleship';
    this.ok = [];
    this.tally(match.winner!);
    this.set({ s: 'end', match, verdict, reason, theirVerdict: null, fleets: [], rematch: { me: false, them: false }, peerLeft: false });
    if (!this.revealed) this.send({ t: 'reveal', salt: this.salt, fleet: this.fleet });
    this.revealed = true;
    this.timer('reveal', 10000, () => {
      const e = this.state;
      if (e.s === 'end' && e.verdict === 'pending') this.set({ ...e, verdict: 'unverified', reason: NO_REVEAL });
    });
  }

  private gameOver(text: string): void {
    const m = this.match!;
    this.toEnd(m, 'pending');
    this.onAnnounce(`${text}. ${m.winner === 'me' ? 'You won' : m.winner === 'draw' ? 'Draw' : m.n > 2 ? this.who(m.out.indexOf(0)) + ' won' : 'You lost'}.`);
  }

  /** The player in seat `by` broke the rules. Two players: the game ends. More: everyone sees it, drops them and plays on. */
  private cheat(reason: string, by: number): void {
    const s = this.state;
    if (s.s !== 'battle') return;
    if (this.n > 2) return by ? this.left(by, false, 'was removed: ' + reason) : this.notice('invalid-move');
    const full = `Cheating detected: ${reason}.`;
    s.match.winner ??= 'me';
    this.toEnd(s.match, 'cheat', full);
    this.onAnnounce(full);
  }

  /** Has every player still in the game revealed a fleet that checked out? Then the result is verified. */
  private proven(e: Extract<AppState, { s: 'end' }>): void {
    const all = this.others(e.fleets);
    if (all) this.timer('reveal');
    this.set({ ...e, ...(all && e.verdict !== 'cheat' && { verdict: 'verified' }) });
  }

  private async onReveal(salt: Uint8Array, fleet: Fleet, from: number): Promise<void> {
    let s = this.state;
    const many = this.n > 2;
    const commit = this.commits[from];
    if (s.s === 'battle') {
      // They ended the game early (they flagged us, or they quit by revealing): counts as their forfeit.
      if (many) return from ? this.left(from) : this.peerGone();
      s.match.winner ??= 'me';
      this.toEnd(s.match, 'pending');
      s = this.state;
    }
    if (s.s !== 'end' || !commit) return;
    // The rules this game was played under, not the ones the host may be editing now.
    const v = await verifyOpponent(s.match.config, commit, salt, fleet, s.match.log[from]!);
    if (!many) this.send({ t: 'verdict', ok: v.ok });
    const e = this.state;
    if (e.s !== 'end') return;
    e.fleets[from] = fleet;
    if (v.ok) this.proven(e);
    else {
      if (!many) this.tally('me');
      this.timer('reveal');
      this.set({ ...e, verdict: 'cheat', reason: (many ? this.who(from) + ': ' : '') + v.reason });
    }
    this.onAnnounce(v.ok ? 'Fleet verified.' : v.reason);
  }

  rematch(): void {
    const s = this.state;
    if (s.s !== 'end' || s.rematch.me || s.peerLeft) return;
    s.rematch.me = true;
    s.editing = false;
    this.send(this.role === 'host' ? { t: 'rematch', config: this.hostConfig() } : { t: 'rematch' });
    if (s.rematch.them) this.toPlacement();
    else this.emit();
  }

  toggleEditing(): void {
    const s = this.state;
    if (s.s === 'end' && this.role === 'host') this.set({ ...s, editing: !s.editing });
  }
}
