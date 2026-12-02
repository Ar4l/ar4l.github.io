import type { Controller } from '../../app/controller';
import { sunkCount } from '../../game/engine';
import { board } from '../grid';
import { h } from '../h';
import { icon } from '../icons';
import { btn, label, settings, type Screen } from '../kit';
import { cap, model, tabs } from './battle';

export function end(ctrl: Controller): Screen {
  const { geo: g, n } = (ctrl.state as { match: { geo: { n: number }; n: number } }).match;
  const many = n > 2;
  const who = tabs(ctrl, false);
  const target = board('Their waters', false, g.n);
  const own = board('Your fleet', true, g.n);
  const head = h('div', 'end-head');
  const stats = h('dl', 'stats');
  const actions = h('div', 'end-actions');
  const el = h(
    'section',
    'screen end',
    head,
    actions,
    stats,
    h('div', 'end-boards', h('div', null, many ? who.el : cap('Their waters'), target.el), h('div', null, cap('Your fleet'), own.el)),
  );
  let lastKey = '';
  const render = () => {
    const s = ctrl.state;
    if (s.s !== 'end') return;
    const m = s.match;
    if (many) who.update(m);
    target.update(model(m.geo, m.target, { reveal: s.fleets[m.aim] }));
    own.update(model(m.geo, m.own, { own: m.fleet }));
    const score = ctrl.score;
    const key = JSON.stringify([s.verdict, s.reason, s.theirVerdict, s.rematch, s.peerLeft, s.editing, ctrl.config]);
    if (key === lastKey) return;
    lastKey = key;
    const v = s.verdict;
    head.replaceChildren(
      label('Game over'),
      h('h2', { cls: 'h1', id: 'result' }, m.winner === 'me' ? 'You won' : m.winner === 'draw' ? 'Draw' : m.winner ? (many ? ctrl.who(m.out.indexOf(0)) + ' won' : 'You lost') : 'Game over'),
      score && h('p', 'mono', score),
      h(
        'p',
        { cls: 'verdict ' + (v === 'verified' ? 'ok' : v), id: 'verdict' },
        v === 'verified' ? [icon('check'), h('span', null, many ? 'Fleets verified' : 'Fleet verified')] : v === 'pending' ? 'Checking their fleet…' : (s.reason ?? 'Result not verified.'),
      ),
      s.theirVerdict === null ? '' : h('p', { cls: 'small muted', id: 'their-verdict' }, s.theirVerdict ? 'Opponent verified your fleet' : "Opponent's check failed"),
    );
    const st = m.stats[m.me]!;
    const rows: [string, number | string][] = [
      ['Shots', st.shots],
      ['Hits', st.hits],
      ['Accuracy', st.shots ? Math.round((st.hits / st.shots) * 100) + '%' : '–'],
      ['Ships lost', sunkCount(m.own)],
      ['Turns', st.turns],
    ];
    if (m.config.items) rows.push(['Items used', st.items]);
    stats.replaceChildren(...rows.map(([k, n]) => h('div', null, h('dt', null, k), h('dd', 'mono', n))));
    const host = ctrl.role === 'host';
    const r = s.rematch;
    const open = !r.me && !s.peerLeft;
    const rematch = btn('Rematch', () => ctrl.rematch(), 'primary', 'rematch');
    rematch.disabled = !open;
    const note = many
      ? s.peerLeft
        ? 'The host left.'
        : r.me
          ? 'Waiting for the others…'
          : r.them && 'The others want a rematch.'
      : s.peerLeft
        ? 'Opponent left.'
        : r.me
          ? host
            ? 'Waiting for opponent…'
            : !r.them && 'Waiting for host…'
          : r.them && 'Opponent wants a rematch.';
    actions.replaceChildren(
      s.editing ? h('div', 'end-settings', settings(ctrl)) : '',
      h('div', 'row-btns', rematch, host && open && btn(s.editing ? 'Done' : 'Change rules', () => ctrl.toggleEditing(), '', 'change-mode'), h('button', { cls: 'textlink', onclick: () => ctrl.leave() }, 'Leave')),
      note ? h('p', { cls: 'status-line', id: 'rematch-note' }, note) : '',
    );
  };
  render();
  return { el, update: render };
}
