// The assault branch of combatMove used to gather `sparesIn` from every neighbour
// of its target and send all of it, with no last-defender rule — even though the
// walkover branch immediately above it has had one for months ("the revolving
// door": West Europe changed hands 8 times in one uploaded game). So the AI fed
// its own income squares into attacks and left them at zero defenders, and the
// enemy walked straight back in.
//
// Measured on the clean build, scripts/probe-axis-expansion.ts: 60% of Axis
// income square-turns ended with <=1 defender and an enemy next door, and about
// half of those squares were gone before the Axis played again.
//
// The guard is deliberately narrow, and both halves of it are pinned here: hold
// the last defender back when the square is STILL reachable once the target
// falls, and send it when taking the target IS the defence.
import { describe, expect, it } from 'vitest';
import { chooseAction } from '../src/ai/heuristic';
import { axisAndAlliesAdapter as A } from '../src/engine/adapter';
import { createGame } from '../src/engine/setup';
import type { Action, GameState, Power, Unit, UnitType } from '../src/engine/types';

function put(s: GameState, t: string, owner: Power, type: UnitType, n: number): void {
  for (let i = 0; i < n; i++) {
    const u: Unit = { id: s.nextUnitId++, type, owner, movesUsed: 0, cargo: [] };
    s.territories[t].units.push(u);
  }
}

/** A bare board: Germany holds Ukraine with ONE infantry and a real stack next
 *  door in East Europe; Russia holds Karelia with one infantry, which is the only
 *  attack worth making. Ukraine is an income square (3 IPC) bordering Karelia, so
 *  the old code used it as a second wave and emptied it.
 *  `lingeringThreat` decides whether anything can still reach Ukraine once
 *  Karelia has fallen — the whole question the guard asks. */
function scenario(lingeringThreat: boolean): GameState {
  const s = createGame(777, []);
  for (const ts of Object.values(s.territories)) ts.units = [];
  s.round = 3;            // past the round-1 opening book
  s.current = 'germany';
  s.phase = 'combatMove';
  s.battle = null;
  s.territories['ukraine-ssr'].owner = 'germany';
  s.territories['east-europe'].owner = 'germany';
  s.territories['karelia-ssr'].owner = 'russia';
  s.territories['caucasus'].owner = 'russia';
  put(s, 'germany', 'germany', 'infantry', 6);   // capitalGarrison, so Berlin sends nothing
  put(s, 'east-europe', 'germany', 'infantry', 5);
  put(s, 'ukraine-ssr', 'germany', 'infantry', 1);
  put(s, 'karelia-ssr', 'russia', 'infantry', 1);
  if (lingeringThreat) put(s, 'caucasus', 'russia', 'infantry', 1);
  return s;
}

/** Every move the AI makes in this combat-move phase. */
function combatMoves(s: GameState): Action[] {
  const out: Action[] = [];
  for (let i = 0; i < 40; i++) {
    const a = chooseAction(s, 'germany');
    if (!a || a.kind === 'endPhase') break;
    const r = A.tryApplyAction!(s, a, 'germany');
    if (!r.ok) throw new Error(`rejected: ${r.reason} — ${JSON.stringify(a)}`);
    out.push(a);
    s = r.state;
    if (s.phase !== 'combatMove') break;
  }
  return out;
}

const from = (as: Action[], t: string) =>
  as.filter((a): a is Action & { path: string[] } => a.kind === 'move' && a.path[0] === t);

describe('the AI keeps the last defender on an income square', () => {
  it('does not strip Ukraine bare to add a second wave to an attack', () => {
    const moves = combatMoves(scenario(true));
    // the attack itself must still happen — this is a guard, not a veto
    expect(from(moves, 'east-europe').length).toBeGreaterThan(0);
    expect(from(moves, 'east-europe')[0].path).toContain('karelia-ssr');
    // ...but not with Ukraine's only infantry
    expect(from(moves, 'ukraine-ssr')).toEqual([]);
  });

  it('sends it anyway when taking the target IS the defence', () => {
    // Nothing is left adjacent to Ukraine once Karelia falls, so holding a unit
    // back buys nothing and costs an attacker.
    const moves = combatMoves(scenario(false));
    expect(from(moves, 'ukraine-ssr').length).toBeGreaterThan(0);
  });
});
