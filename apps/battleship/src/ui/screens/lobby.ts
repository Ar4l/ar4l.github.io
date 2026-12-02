import type { Controller } from '../../app/controller';
import { h } from '../h';
import { btn, copyBtn, gameUrl, inApp, label, linkBox, prettyUrl, settings, shareBtn, status, type Screen } from '../kit';

/** Everyone in the game, by seat: "You, Sam, Player 3". */
const roster = (ctrl: Controller) => h('p', { id: 'roster' }, h('span', 'label', 'In the game '), ctrl.players.map((_, i) => ctrl.who(i)).join(', '));

export function lobbyHost(ctrl: Controller): Screen {
  const code = h('div', { cls: 'room-code mono', id: 'room-code' });
  const link = linkBox('', 'room-link');
  const net = h('div');
  const wait = h('div');
  const rules = h('div', 'lobby-settings');
  const start = btn('Start game', () => ctrl.start(), 'primary', 'start');
  const url = () => gameUrl(String((ctrl.state as { code: number }).code));
  const direct = () => void ctrl.startDirectHost();
  const el = h(
    'section',
    'screen lobby',
    h('div', 'stack', label('Game code'), code, link, h('div', 'row-btns', copyBtn(url, 'Copy link', 'copy-link'), shareBtn(url)), wait, inApp('code'), net),
    rules,
    h('div', 'lobby-foot row-btns', start, btn('Cancel', () => ctrl.leave(), 'quiet')),
  );
  let had = 0;
  const update = () => {
    const s = ctrl.state;
    const n = ctrl.n;
    if (s.s !== 'lobby-host') return;
    code.textContent = String(s.code);
    link.textContent = prettyUrl(url());
    start.disabled = n < 2;
    if (n === had) return;
    had = n;
    // Up to four can join the code; the host starts when everyone is in.
    wait.replaceChildren(n < 2 ? status('Waiting for your friends…') : roster(ctrl), n > 1 && n < 4 ? h('p', 'small muted', 'Start now, or wait for more players (up to 4).') : '');
    // The rules for two players only lock with a third player.
    rules.replaceChildren(h('h2', 'h3', 'Rules'), settings(ctrl));
  };
  const more = () => {
    const s = ctrl.state;
    update();
    if (s.s !== 'lobby-host') return;
    net.replaceChildren(
      s.relaysDown
        ? h('div', 'callout', h('p', null, "Can't reach the matchmaking network. Use a direct link instead."), btn('Use a direct link', direct, 'primary', 'use-direct'))
        : h('p', 'small muted', 'Trouble connecting? ', h('button', { cls: 'textlink', id: 'use-direct', onclick: direct }, 'Use a direct link'), ' (two players).'),
    );
  };
  more();
  return { el, update: more };
}

export function lobbyGuest(ctrl: Controller): Screen {
  const el = h('section', 'screen narrow');
  const update = () => {
    const s = ctrl.state;
    if (s.s !== 'lobby-guest') return;
    el.replaceChildren(
      label('Game code'),
      // In: the host has sent the list of players.
      ...(ctrl.n > 1
        ? [h('h2', 'h2', `Game ${s.code}`), roster(ctrl), status('Waiting for the host to start'), btn('Leave', () => ctrl.leave(), 'quiet')]
        : [
            h('h2', 'h2', `Joining game ${s.code}…`),
            ...(s.slow
              ? [
                  status('Still looking for the host'),
                  h('p', null, 'This can take a while on a slow network, or if your friend switched apps to send the code: the game starts when they come back. Still nothing? Check the code, or ask for a direct link.'),
                  btn('Back', () => ctrl.leave()),
                ]
              : [status('Looking for the host'), btn('Cancel', () => ctrl.leave(), 'quiet')]),
          ]),
    );
  };
  update();
  return { el, update };
}
