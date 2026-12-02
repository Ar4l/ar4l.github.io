import { decodeFleet, decodeShip, encodeFleet, encodeShip } from '../game/board';
import { decodeConfig, encodeConfig } from '../game/rules';
import type { Config, Entry, Fleet, ItemId } from '../game/types';

/**
 * 7: 3 and 4 players (PLAYERS, a target seat on FIRE and USE, frames relayed by the host).
 * 6: HELLO carries the player id and name. 5: airstrike scatter, item pickups (config flag bit 6).
 * 4: independent fleet, turns and items settings; simultaneous salvo.
 */
export const PROTO_VERSION = 7;

export type Msg =
  /** Then, as UTF-8: the player id (8 ASCII characters, '' if absent) and name (cut to 16 UTF-16 units). */
  | { t: 'hello'; ver: number; role: 0 | 1; id: string; name: string }
  /** Host to each guest, whenever someone joins or leaves the lobby: the guest's seat and every name by seat (the host is seat 0). */
  | { t: 'players'; you: number; names: string[] }
  | { t: 'config'; config: Config }
  | { t: 'ready'; board: Uint8Array; coin: Uint8Array }
  | { t: 'coin'; nonce: Uint8Array }
  /** `at`: the seat attacked. Only sent with 3 or 4 players (FIRE: a last byte of 200 + seat; USE: a fifth byte). */
  | { t: 'fire'; cells: number[]; at?: number }
  | { t: 'answer'; entries: Entry[] }
  | { t: 'use'; item: ItemId; a: number; b: number; at?: number }
  | { t: 'sonar'; count: number }
  | { t: 'reveal'; salt: Uint8Array; fleet: Fleet }
  | { t: 'verdict'; ok: boolean }
  | { t: 'rematch'; config?: Config }
  | { t: 'bye' }
  | { t: 'ping' }
  | { t: 'pong' };

/** Opcode per message type; one byte, then the body. */
const OP = { hello: 1, config: 2, ready: 3, coin: 4, players: 5, fire: 16, answer: 17, use: 18, sonar: 19, reveal: 32, verdict: 33, rematch: 48, bye: 49, ping: 50, pong: 51 } as const;

export function encode(m: Msg): Uint8Array {
  const body: ArrayLike<number>[] =
    m.t === 'hello' ? [[m.ver, m.role], new TextEncoder().encode(m.id + m.name)]
    : m.t === 'config' || m.t === 'rematch' ? (m.config ? [encodeConfig(m.config)] : [])
    : m.t === 'ready' ? [m.board, m.coin]
    : m.t === 'coin' ? [m.nonce]
    : m.t === 'players' ? [[m.you], new TextEncoder().encode(m.names.join('\n'))]
    : m.t === 'fire' ? [m.cells, m.at! >= 0 ? [200 + m.at!] : []]
    : m.t === 'answer' ? m.entries.map((e) => (e.code > 1 ? [e.cell, e.code, ...encodeShip(e.ship!)] : [e.cell, e.code]))
    : m.t === 'use' ? [[m.item, m.a, m.b], m.at! >= 0 ? [m.at!] : []]
    : m.t === 'sonar' ? [[m.count]]
    : m.t === 'reveal' ? [m.salt, encodeFleet(m.fleet)]
    : m.t === 'verdict' ? [[+m.ok]]
    : [];
  return Uint8Array.from([OP[m.t], ...body.flatMap((p) => Array.from(p))]);
}

/** null for anything malformed. */
export function decode(u: Uint8Array): Msg | null {
  const n = u.length;
  const [op, a = 0, b = 0, c = 0] = u;
  const config = decodeConfig(u.subarray(1));
  switch (op) {
    case OP.hello: {
      // Any length from 3 up, so a HELLO from an older or newer version still shows its version.
      const s = new TextDecoder().decode(u.subarray(3));
      return n > 2 && b < 2 ? { t: 'hello', ver: a, role: b as 0 | 1, id: s.slice(0, 8), name: s.slice(8, 24) } : null;
    }
    case OP.config:
      return config && { t: 'config', config };
    case OP.ready:
      return n === 65 ? { t: 'ready', board: u.slice(1, 33), coin: u.slice(33) } : null;
    case OP.coin:
      return n === 17 ? { t: 'coin', nonce: u.slice(1) } : null;
    case OP.players: {
      const names = new TextDecoder().decode(u.subarray(2)).split('\n');
      return names.length < 5 && a < names.length ? { t: 'players', you: a, names } : null;
    }
    case OP.fire: {
      const cells = [...u.subarray(1)];
      const at = cells.at(-1)! > 199 ? { at: cells.pop()! - 200 } : null;
      return cells.length && cells.length < 6 && cells.every((x) => x < 196) && !(at && at.at > 3) ? { t: 'fire', cells, ...at } : null;
    }
    case OP.answer: {
      const entries: Entry[] = [];
      for (let i = 1; i < n; ) {
        const cell = u[i++]!;
        const code = u[i++] ?? 9;
        const ship = code > 1 ? decodeShip(u[i++] ?? 0, u[i++] ?? 9) : null;
        if (cell > 195 || code > 11 || i > n || (code > 1 && !ship)) return null;
        entries.push(ship ? { cell, code, ship } : { cell, code });
      }
      return { t: 'answer', entries };
    }
    case OP.use:
      return (n === 4 || (n === 5 && u[4]! < 4)) && a < 5 ? { t: 'use', item: a as ItemId, a: b, b: c, ...(n > 4 && { at: u[4]! }) } : null;
    case OP.sonar:
      return n === 2 && a < 10 ? { t: 'sonar', count: a } : null;
    case OP.reveal: {
      const fleet = n > 17 && decodeFleet(u.subarray(17));
      return fleet ? { t: 'reveal', salt: u.slice(1, 17), fleet } : null;
    }
    case OP.verdict:
      return n === 2 && a < 2 ? { t: 'verdict', ok: a === 1 } : null;
    case OP.rematch:
      return n === 1 ? { t: 'rematch' } : config && { t: 'rematch', config };
    case OP.bye:
    case OP.ping:
    case OP.pong:
      return n === 1 ? { t: (['bye', 'ping', 'pong'] as const)[op - OP.bye]! } : null;
  }
  return null;
}
