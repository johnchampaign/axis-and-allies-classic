// The AI's `danger` gate (which loosens an Allied power's attack margin when the
// Axis are closing on 84) must follow the game's actual win conditions. With the
// house rule `axisEconVictory: false` there is no Axis economic line at all, so
// there is nothing to race and the gate must stay shut.
//
// The regression that would really hurt is the other direction: a save written
// before the field existed has it ABSENT, and must still read as the standard
// game. That is what `?? true` is for, and it is what this pins down.
import { describe, expect, it } from 'vitest';
import { chooseAction } from '../src/ai/heuristic';
import { axisAndAlliesAdapter as A } from '../src/engine/adapter';
import { createGame } from '../src/engine/setup';
import type { Action, GameState, Power } from '../src/engine/types';

/** Play a fixed number of AI decisions and record them, so two states can be
 *  compared move for move rather than on a summary statistic. */
function trace(s: GameState, steps = 120): string[] {
  const out: string[] = [];
  for (let i = 0; i < steps; i++) {
    const actor = A.currentActor(s);
    if (!actor || s.winner) break;
    const a = chooseAction(s, actor as Power) ?? ({ kind: 'endPhase' } as Action);
    const r = A.tryApplyAction!(s, a, actor as Power);
    if (!r.ok) { out.push(`REJECTED ${JSON.stringify(a)}`); break; }
    out.push(`${actor}:${JSON.stringify(a)}`);
    s = r.state;
  }
  return out;
}

describe('the AI follows the game\'s own victory conditions', () => {
  it('a save with the field absent plays exactly like the standard game', () => {
    const withField = createGame(20261208, []);
    expect(withField.axisEconVictory).toBe(true);

    const older = createGame(20261208, []);
    delete (older as { axisEconVictory?: boolean }).axisEconVictory;
    expect('axisEconVictory' in older).toBe(false);

    expect(trace(older)).toEqual(trace(withField));
  });

  it('turning the Axis economic win off does not break AI play', () => {
    const s = createGame(20261208, [], { axisEconVictory: false });
    const moves = trace(s);
    expect(moves.length).toBeGreaterThan(50);
    expect(moves.some((m) => m.startsWith('REJECTED'))).toBe(false);
  });
});
