// The optional "no Axis economic victory" house rule (live report
// xlrrvwa1v71n09h6). On by default: the Axis win the moment Germany + Japan's
// combined production reaches 84 at the end of a round (spec §11.2). Switched
// off, that condition simply does not exist, and the Axis are left the
// two-capital military win — which still works, so the game stays winnable by
// both sides rather than becoming an Allied-only race.
//
// The case most likely to break quietly is a save written before the field
// existed: it has no `axisEconVictory` at all, and must read as the standard
// game. That is asserted explicitly below, by deleting the field.
import { describe, expect, it } from 'vitest';
import { productionLevel } from '../src/engine/helpers';
import { createGame } from '../src/engine/setup';
import { applyEndPhase, captureTerritory } from '../src/engine/turn';
import { CAPITAL_OF, TURN_ORDER, type GameState, type Power } from '../src/engine/types';

/** Hand every income territory on the board to `side`, so the next end-of-round
 *  check sees a production level far past any line. */
function giveBoardTo(s: GameState, owner: Power): void {
  for (const ts of Object.values(s.territories)) {
    if (ts.owner !== null) ts.owner = owner;
  }
}

/** Run turns until the round ticks over (the economic check runs at the end of
 *  a full round, after the last power in TURN_ORDER). Returns the state. */
function endRound(s: GameState): GameState {
  let guard = 0;
  const startRound = s.round;
  while (s.round === startRound && !s.winner && guard++ < 50) {
    const actor = s.current;
    // walk this power through its phases to the end of its turn
    let inner = 0;
    while (s.current === actor && !s.winner && inner++ < 20) {
      const r = applyEndPhase(s, actor);
      if (!r.ok) throw new Error(`endPhase rejected for ${actor}: ${r.reason}`);
    }
  }
  return s;
}

describe('Axis economic victory house rule', () => {
  it('is ON by default — createGame sets the flag and 84 still wins', () => {
    const s = createGame(4242, []);
    expect(s.axisEconVictory).toBe(true);
    giveBoardTo(s, 'germany');
    expect(productionLevel(s, 'germany')).toBeGreaterThanOrEqual(84);
    endRound(s);
    expect(s.winner).toBe('axis');
    expect(s.winReason).toMatch(/economic victory/i);
  });

  it('createGame turns it off when asked', () => {
    const s = createGame(4242, [], { axisEconVictory: false });
    expect(s.axisEconVictory).toBe(false);
  });

  it('OFF: the Axis owning the whole board does NOT end the game', () => {
    const s = createGame(4242, [], { axisEconVictory: false });
    giveBoardTo(s, 'germany');
    expect(productionLevel(s, 'germany')).toBeGreaterThanOrEqual(84);
    endRound(s);
    expect(s.winner).toBeNull();
  });

  // The military win is decided in captureTerritory, not at the end of a round,
  // so these take the capitals the way the game does.
  it('OFF: the Axis can still win by taking two Allied capitals', () => {
    const s = createGame(4242, [], { axisEconVictory: false });
    captureTerritory(s, CAPITAL_OF.russia, 'germany', []);
    expect(s.winner).toBeNull(); // one capital is not enough
    captureTerritory(s, CAPITAL_OF.uk, 'germany', []);
    expect(s.winner).toBe('axis');
    expect(s.winReason).toMatch(/two Allied capitals/i);
  });

  it('OFF: the Allies can still win by taking Berlin and Tokyo', () => {
    const s = createGame(4242, [], { axisEconVictory: false });
    captureTerritory(s, CAPITAL_OF.germany, 'russia', []);
    captureTerritory(s, CAPITAL_OF.japan, 'russia', []);
    expect(s.winner).toBe('allies');
    expect(s.winReason).toMatch(/Berlin and Tokyo/i);
  });

  it('a save written before the rule existed reads as the standard game', () => {
    const s = createGame(4242, []);
    // exactly what an older snapshot decodes to: no such field at all
    delete (s as { axisEconVictory?: boolean }).axisEconVictory;
    expect('axisEconVictory' in s).toBe(false);
    giveBoardTo(s, 'germany');
    endRound(s);
    expect(s.winner).toBe('axis');
    expect(s.winReason).toMatch(/economic victory/i);
  });

  it('OFF does not disturb the Allied economic house rule', () => {
    const s = createGame(4242, [], { axisEconVictory: false, alliedEconWin: 100 });
    expect(s.axisEconVictory).toBe(false);
    expect(s.alliedEconWin).toBe(100);
    giveBoardTo(s, 'usa');
    endRound(s);
    expect(s.winner).toBe('allies');
    expect(s.winReason).toMatch(/Allied economic victory/i);
  });

  it('the flag changes nothing about whose turn order runs', () => {
    const on = createGame(99, []);
    const off = createGame(99, [], { axisEconVictory: false });
    expect(on.current).toBe(off.current);
    expect(TURN_ORDER).toContain(on.current);
  });
});
