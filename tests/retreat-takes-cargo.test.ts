// Troops aboard a transport retreat with it.
//
// Live report uveebjyft1obg4d7: on G1 Germany sailed a battleship, a sub and a
// transport carrying 2 infantry into the West Mediterranean against the UK
// battleship, lost the sub, and retreated to the Central Mediterranean. The
// ships left; the 2 infantry stayed behind in the enemy's sea zone (cargo is
// not a combatant in a sea battle, so the retreat never saw it). The space then
// re-opened as a battle with no attackers, forever — the game was locked.
// Cargo travels with its transport (spec §5.2).
import { describe, expect, it } from 'vitest';
import { axisAndAlliesAdapter as A } from '../src/engine/adapter';
import { beginTurnSnapshot, createGame } from '../src/engine/setup';
import { def } from '../src/engine/data';
import { pendingBattleSpaces } from '../src/engine/turn';
import type { Action, GameState, Power, Unit, UnitType } from '../src/engine/types';

let nextId = 62000;
function addUnit(s: GameState, t: string, type: UnitType, owner: Power, extra: Partial<Unit> = {}): Unit {
  const u: Unit = { id: nextId++, type, owner, movesUsed: 0, cargo: [], ...extra };
  s.territories[t].units.push(u);
  return u;
}
function apply(s: GameState, a: Action, p: Power): GameState {
  const r = A.tryApplyAction!(s, a, p);
  if (!r.ok) throw new Error(`action rejected: ${r.reason}`);
  return r.state;
}

const TARGET = 'west-mediteranean-sea-zone';
const STAGE = 'central-mediteranean-sea-zone';

/** Play the reported attack until Germany is offered a retreat, then take it.
 *  Returns null when the dice end the battle before a retreat is on offer. */
function attackAndRetreat(seed: number): GameState | null {
  let s = createGame(seed);
  s.current = 'germany';
  s.phase = 'combatMove';
  beginTurnSnapshot(s);
  s.phase = 'combatMove';
  for (const [tid, ts] of Object.entries(s.territories)) {
    if (def(tid).water) ts.units = [];
  }
  addUnit(s, TARGET, 'battleship', 'uk');
  const i1 = addUnit(s, STAGE, 'infantry', 'germany');
  const i2 = addUnit(s, STAGE, 'infantry', 'germany');
  addUnit(s, STAGE, 'transport', 'germany', { cargo: [i1.id, i2.id] });
  addUnit(s, STAGE, 'battleship', 'germany');
  s.rng = seed;
  s = apply(s, {
    kind: 'move',
    unitIds: s.territories[STAGE].units
      .filter((u) => u.type === 'transport' || u.type === 'battleship').map((u) => u.id),
    path: [STAGE, TARGET],
  } as Action, 'germany');
  s = apply(s, { kind: 'endPhase' } as Action, 'germany');
  s = apply(s, { kind: 'startBattle', territory: TARGET } as Action, 'germany');
  for (let i = 0; i < 50 && s.battle; i++) {
    if (s.battle.stage === 'retreatDecision' && s.battle.pendingHits.length === 0) {
      const transportAlive = s.territories[TARGET].units.some((u) => u.type === 'transport');
      if (!transportAlive) return null;
      return apply(s, { kind: 'retreat', to: STAGE } as Action, 'germany');
    }
    const actor = A.currentActor(s);
    if (!actor) return null;
    const a = A.legalActions(s, actor)[0];
    if (!a) return null;
    s = apply(s, a as Action, actor);
  }
  return null;
}

describe('retreating from a sea battle', () => {
  it('takes the troops aboard a transport along', () => {
    let s: GameState | null = null;
    for (let seed = 1; seed <= 60 && !s; seed++) s = attackAndRetreat(seed);
    expect(s, 'no seed reached a retreat with the transport afloat').not.toBeNull();
    const left = s!.territories[TARGET].units.filter((u) => u.owner === 'germany');
    expect(left).toHaveLength(0);
    const home = s!.territories[STAGE].units;
    const transport = home.find((u) => u.type === 'transport')!;
    expect(transport.cargo).toHaveLength(2);
    for (const cid of transport.cargo) expect(home.some((u) => u.id === cid)).toBe(true);
    // and the abandoned zone no longer reads as a battle Germany still owes
    expect(pendingBattleSpaces(s!)).not.toContain(TARGET);
  });
});
