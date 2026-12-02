# TODO

Tick items (`[x]`) when done and verified. Owner in brackets.

## Carried over
- [x] Guest switching apps mid-join gets a false "Couldn't connect" (half-done in `src/net/room.ts`) [logic]
- [x] Large phones in landscape (≥900×≤500) get the desktop layout and scroll sideways [ui]

## Gameplay
- [x] Cross bomb can't be aimed at an already-hit square — allow it (skip already-revealed cells; block only if nothing new would be hit) [logic]
- [x] Add Airstrike item [logic + ui] — item 4, cost 4, 5 cells on a diagonal; Rotate toggles ↘/↙
- [x] "Extra shot after a hit" also available in Items mode [logic + ui]
- [x] Prefire: queue your next shot(s) during the opponent's turn; fires when your turn starts [logic + ui]
- [x] Map size choice; larger maps get islands (no ships on them, torpedoes stop at them) [logic + ui]
- [x] Russian mode ("Морской бой"): 1×4, 2×3, 3×2, 4×1 ships, no touching, hit = shoot again (check other games for variants) [logic + ui]

## UI / UX
- [x] Torpedo UI cleaner [ui]
- [x] Toggles look better [ui]
- [x] Much clearer when it's your turn [ui]
- [x] Mobile battle fits one screen; scrolling only for extra details; minimap of your own fleet [ui]
- [x] Review every screen: clearer, simpler layout and selection; keep the design language [design → ui]
- [x] Item bar labels fit on narrow phones (11.5px below 380px, no side padding, clipped as a last resort) [ui]
- [x] Russian placement legend: one non-wrapping group per class, name and ×n first, then its capsules [ui]

## Round 5: orthogonal rules
- [x] Replace Mode with independent settings: Fleet (Standard / Russian), Turns (One shot / Salvo / Salvo simultaneous), Items (Off / On, one-shot turns only) [logic + ui]
- [x] Russian + Salvo works (Russian drops "hit shoots again" under Salvo); Salvo shots = ships left, capped at 5 [logic]
- [x] Simultaneous Salvo: both pick shots at once, resolve when both sent; draw if both fleets sink in the same round; prefire hidden in this mode [logic + ui]

## Round 6: items
- [x] Rebalance items (research other games + a quick simulation of value per energy) [logic]
- [x] Airstrike: hits the chosen square plus random squares near it, as in other games (fair randomness from the shared seed) [logic + ui]
- [x] New item source "Pickups": item squares appear on the target board; shooting one gives you an item (inventory instead of energy) [logic + ui]
- [x] Prefire in Items mode: queue an item (aimed) during their turn; it fires first at turn start, skipped with a note if unaffordable [logic + ui]

## Round 7: stats
- [x] Series score for the current connection ("You 3 – 2 Sam") on the end screen and in the header during placement and battle [logic + ui]
- [x] Player id (6 random bytes, base64) and optional name ("Your name" on home, ≤ 16 chars) sent in HELLO; protocol version 6 [logic + ui]
- [x] Head-to-head record per friend, keyed by their id, with their latest name [logic]
- [x] Stats screen from home: games, wins, losses, draws, win rate, current and best streak, average accuracy, head to head (name, W–L–D, last played), Reset stats with a confirm; loaded on demand [ui]
- [x] Rules: a cheat verdict counts as a win for the honest side (a loss turns into a win when their fleet fails verification); an opponent leaving mid-battle is a forfeit win; draws are draws; each game counted once, rematches included [logic]
- [x] Storage blocked (private mode): stats live in memory for the session, nothing throws [logic]
- [x] Unit tests (log, summary, storage blocked, HELLO, controller), e2e (series after a game and a rematch on both sides, Stats totals and reset, axe on Stats) [tests]

## Round 8: 3 and 4 players
- [x] Engine by seat: a board, energy and stats per player, turns round the seats, a sunk fleet is out, last fleet afloat wins [logic]
- [x] Free-for-all: pick one opponent a turn; One shot and Salvo turns, energy items, extra shot, no-touch, every fleet and map, turn timer [logic + ui]
- [x] Code lobby for up to 4: the list of players, the host presses Start; simultaneous salvo and Pickups lock with a third player [logic + ui]
- [x] The host relays the guests' moves (protocol 7: PLAYERS, a target seat on FIRE and USE) [logic]
- [x] A player who leaves or loses the link is skipped; the host can remove a silent player; the host leaving ends the game [logic + ui]
- [x] Opponent tabs on the battle and end screens; names in the turn bar and result line [ui]
- [x] Every fleet checked at the end; an illegal move removes that player [logic]
- [x] Unit tests (engine by seat, codec, whole games of 3 and 4 through a relaying host, leaving, removing, cheating), e2e over the matchmaking network (3 players with a rematch; 4 with one leaving and the host leaving) [tests]

## Round 8 notes

- PLAN.md §15 has the rules, the star topology and why not a mesh, and what happens when a player leaves.
- A two-player code game now waits for the host's Start too, since the host can't know whether a third player is coming. The direct link still starts at once.
- Seats are fixed once the game starts. A seat that left stays empty in rematches; its tab is not shown.
- Not built for 3 and 4 players: simultaneous salvo, Pickups, prefire, the direct link, a series score, head to head.
- The size budget went from 46.0 to 49.0 KB (48,760 B measured, +2.76 KB). Nothing was trimmed to pay for it.

## Round 7 notes

- Stored as one log entry per finished game (`[time, winner, their id, their name, my hits, my shots, forfeit]` in `localStorage['bs:stats']`, about 45 bytes a game) rather than running totals. Appending is all every game has to load; the totals, streaks and per-friend records are summed by the lazy Stats screen (`app/summary.ts`). Head to head groups by id and shows the latest name. The log is not capped.
- Leaving a battle yourself counts as a loss (the opponent gets the forfeit win), so quitting can't dodge one. Losing the link while in the background ("away") counts as nothing on that side, which can't tell who dropped.
- Draws show on the Stats screen; the series line counts wins only ("You 1 – 1 Sam" after a win, a loss and a draw).
- In placement and battle the series score leads the header's rules line; on phones, where that line is hidden, it takes the place of the wordmark.
- Accuracy is the mean of each game's hit rate, over games where I fired.
- A v5 client meeting a v6 one: the v6 side shows "different version"; the v5 side rejects the longer HELLO and sees the opponent leave. HELLO now decodes at any length, so later versions will show the version notice on both sides.
- The home illustration is loaded only on screens 900 px wide or more (0.07 KB off the entry; phones never fetch it). The session is at 45,997 of 46,000 B: the next feature needs to trim first.

## Round 6 notes

- Costs are now Sonar 3, Torpedo 4, Cross 4, Line 4, Airstrike 5 (simulation and sources in PLAN.md §7).
- The Airstrike aims at any square and hits it plus 4 random untargeted squares of the 5×5 around it, drawn from the seed and the board's resolved-cell count. The preview shows the 5×5; there is no Rotate. This replaces UX-SPEC §9.5.
- "Items from: Energy | Pickups" sits under the rule switches while Items is on. An item square is a small diamond with the item's initial. In Pickups the item bar shows ×count held and the side panel "Held n/3" in place of energy.
- On their turn an item can be picked, aimed and queued (the button reads "Queue"). The strip says "Next: Cross, E4", then "Firing Cross"; if it can't be paid for at turn start it says "Skipped Cross bomb".

## UI notes (round 4)

Where the UI differs from UX-SPEC.md, mostly to stay under 44 KB:
- The host's rules are not saved in `localStorage` (§3, a proposal). There is no "Fleet details" link under the tally, because the lists are one short scroll below.
- The prefire tip ("Tap a square to queue your next shot.") goes in the side panel, not the turn bar, so the bar keeps showing the last result. In Items mode it replaces the item hint for the whole of their turn.
- The Map control also offers 8×8 (logic's Small size).
- Board titles are hidden in landscape as well as portrait, because the board is sized to the full height.
- There is no live-region message for "Firing queued shot E4". "Queued E4", "Removed E4" and "Queue cleared" are announced.
- Labels on a receded board are not dimmed to 70%, because axe flags the contrast.
- No stipple pattern on land.

## UI notes (round 5)

- The Turns control reads One shot / Salvo / **Simultaneous** (the rules line says "Salvo, simultaneous"): "Salvo (simultaneous)" does not fit a 320 px phone. Segments keep equal widths but never get narrower than their label.
- Simultaneous: the side panel says "They're still picking." / "They're ready."; after sending, the turn bar says "Waiting for them". The result line names both salvos ("You hit E4 · They missed all 5").
- The end screen's "Change mode" is now "Change rules".

## Logic API for UI

Protocol is now version 6 (HELLO carries the player id and name; CONFIG is 6 bytes with the Pickups flag in bit 6, ships are 2 bytes). Full rules are in PLAN.md §5–7.1.

**Config** (`game/types.ts`, round 5): `{ russian, turns: 0 one shot | 1 salvo | 2 simultaneous, items, extraShot, noTouch, timer, size: 0 small 8×8 | 1 classic 10×10 | 2 large 12×12 | 3 huge 14×14, seed }`.
- Use `ctrl.setConfig({ size })`, `ctrl.setConfig({ russian: true })`, and so on. The controller normalises through `normConfig`: Russian forces `size 1` and `noTouch`, and `extraShot` with one-shot turns; Salvo turns force `items` and `extraShot` off.
- Simultaneous: both sides are `myTurn` while picking and `awaitingAnswer` after sending; `match.round.them` is set once their salvo is in. `match.winner` can be `'draw'`.
- The host rolls `seed` itself for every game. The UI never sets it.
- `rules`: `SIZES` = [8, 10, 12, 14], `rulesLine(config)` (e.g. "Russian · Salvo, simultaneous · 10×10 · No timer").

**Geometry** (`Geo`, from `geoOf(config)`; memoised, so it is safe to call every render):
- `n` is the side length. A cell is `row * n + col`.
- `fleet` holds the ship lengths in fleet order, and `names` the ship names. Russian has duplicate names ("Cruiser" ×2, …).
- `islands: Set<Cell>`, `total` (ship cells), `noTouch`.
- During placement use `ctrl.geo`, which comes from the current config. During a battle or at the end use `match.geo`, which holds that game's rules.
- `match.target.shot` and `match.own.shot` include the islands from the start, so check `geo.islands.has(c)` first to draw them as land.
- `match.target.known` now also includes the diagonal neighbours of hits when ships can't touch.

**Changed signatures** (every function now takes the geo first):
- `shipCells(g, ship, i)`, `occupancy(g, fleet)`, `fleetLegal(g, fleet)`, `canPlace(g, fleet, i, ship)`, `neighbours8(c, n)`, `row(c, n)`, `randomFleet(g, rng)`.
- `itemParamsValid(g, item, a, b)`, `footprint(g, item, a, b)`, `torpedoLine(g, a, b)`, `clampSonar(g, cell)`, `clampLine(g, cell, vertical)`.
- `cellName(c, n = 10)`, `parseCell(s, n = 10)`, `untargeted(match, board = match.target)`.
- UI helpers I changed minimally to compile: `grid.capsule(ship, len, cls)`, `grid.sunk(ship, len, anim)`, `grid.cellsOf(g, ship, i)`, `battle.model(g, board, opts)`.
- `grid.ts` itself (cells, keyboard nav, `cellAt`, SVG viewBox) is still hard-coded to 10×10. That is enough for Classic, Salvo, Items and Russian, but Small, Large and Huge need it to use `g.n`.

**Airstrike** (`items.AIRSTRIKE = 4`, round 6: cost 5, a scatter):
- `a` is any cell, `b` is 0. `footprint` gives the 5×5 area for the preview; `scatter(g, a, shot)` gives the struck cells.
- `ITEMS` now has 5 entries, and the ids equal the indexes.
- Area items (Cross, Line, Airstrike) may be aimed at already-hit cells. They are legal unless every footprint cell is already resolved.

**Extra shot in Items mode:** any hit by a shot, a torpedo or an area item gives another turn. Sonar never does. An extra turn adds no energy.

**Prefire** (purely local, `Controller`; follows UX-SPEC §8):
- `ctrl.queue: number[]` holds the queued cells, in order.
- `ctrl.prefireMax(match)` gives how many cells can be queued: Salvo `shotsAllowed`, otherwise 3 with extra shot on (Russian included), else 1.
- `ctrl.prefire(cell)` toggles a cell. It only works in phase `'theirTurn'`, and ignores cells that are already shot or are islands. When the queue is full a new pick is ignored, except that a 1-cell queue swaps.
- `ctrl.clearPrefire()` empties the queue.
- When my turn starts, cells already fired at and shots I no longer have are dropped. 300 ms later the queue fires: the whole salvo, or `queue[0]` alone (the next one fires after a hit). So "Firing E4" is `phase === 'myTurn' && queue.length`. A Salvo queue that is too short becomes `ctrl.sel` at once.
- Leftovers are dropped when my turn passes. Any move of my own (`ctrl.attack`, `fireSalvo`, the timer) cancels the queue.
- UI to do: on their turn, route target-board taps to `ctrl.prefire`, show the queued cells and a Clear link, and make Esc clear the queue.

**Where this differs from UX-SPEC proposals** (the logic owner's call; none of it changes the UI):
- Airstrike `a` is the diagonal's *centre*, not its top end, so hovering aims it the same way the Cross does. Use `clampAirstrike`. `b` is 0 for ↘ and 1 for ↙, as the spec says.
- Sizes: `SIZES` also has Small 8×8 (size 0). Leave it out of the MAP control if you only want 10/12/14.
- The fleet grows with the board, as TODO asked: 12×12 has 7 ships and 22 cells, 14×14 has 8 ships and 26 cells (PLAN.md §7.1). The ship names come from `geo.names`.
- Islands: 3 islands on 12×12 and 5 on 14×14, each 2–4 cells (about 6–8% land), kept 1 cell from the edge and 2 cells apart.
