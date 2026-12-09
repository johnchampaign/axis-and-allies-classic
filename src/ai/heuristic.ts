// Heuristic AI: one decision per call over the same action vocabulary humans
// use. Stateless — every call re-reads the state, so it works in the server's
// batch-advance loop and in headless benchmarks. Strategy is deliberately
// plain (framework decisions.md: a ~300-line heuristic beats random ~95%):
//   - no weapons development; spend income on infantry/armor (+ a fighter when rich)
//   - attack only with a comfortable strength edge; grab walkovers
//   - casualties weakest-first (least combat value lost); press battles it is
//     winning, retreat otherwise; pull subs out of air-only fights
//   - land its aircraft, march idle units toward the front, mobilize at the
//     factory nearest the enemy
// Callers must validate via tryApplyAction and fall back to a random legal
// action if the suggestion is rejected (never trust a heuristic blindly).
import { CANALS, def, UNITS } from '../engine/data';
import {
  airDistances, airRange, canalOpen, capitalHeldByEnemy, hasLandingSpot, isEnemy, isEnemyOccupied,
  isFriendlySpace, newComplexSlotsLeft, productionLevel, terr,
} from '../engine/helpers';
import { battleOpponents } from '../engine/combat';
import { airPath, legalActions } from '../engine/legal';
import { openingAction } from './openings';
import { pendingBattleSpaces } from '../engine/turn';
import { CAPITAL_OF, SIDE_OF, TURN_ORDER, type Action, type GameState, type Power, type Unit, type UnitType } from '../engine/types';

// Economic victory fires when one side's combined production reaches this (spec
// §11). The Allies must actively deny it — retake income, liberate capitals.
const ECON_WIN = 84;
// Note for anyone reaching for an earlier economic gate than `danger` below:
// 70 is a DEAD END, but not for the reason first recorded here. The old note
// said it "fires too rarely to matter — all-heuristic axis income peaks at ~66",
// which measures the wrong matchup: in self-play nobody rushes production, so of
// course the gate idles. Re-measured 2026-11-20 on the strong-axis harness at
// standard@13, where the rush is real, the gate fires in 7 of the 7 games we
// lose, 10.7 rounds before the Axis crosses 84 (vs 6.3 at 75, and in three of
// those seven the current gate gives ZERO rounds of warning).
//
// Lowering it to 70 anyway changed NOTHING: econ wins 7/16 both arms, peak axis
// income 75.4 both arms (max 93 both), Russia fell 9/16 both, tournament 41 ->
// 40 decisive of 48. Warning time was never the bottleneck. `danger` only
// loosens the attack margin, and the Allies already retake lost income 470 times
// per 16 games — they cannot HOLD it. Spend effort on holding reconquered
// ground, not on noticing sooner. See also the DEAD END note on the amphibious
// commit in transportPlay().
// DEAD END, do not redo (2026-07-26): re-scoring amphibious targets to prefer
// undefended income — a free-capture bonus, and an extra income weight once axis
// production passes 70 — was measured on the strong-axis harness and made things
// WORSE (econ wins 5/16 -> 7/16 with both terms, 5/16 with the free-capture term
// alone). Target preference is not the bottleneck: the games are decided by
// round 6-9, far too early for any Allied offensive to matter. What worked was
// defensive — see the last-defender guard in noncombat().
// DEAD END, do not redo (2026-12-08): making the AI play the AXIS economic game
// by changing what it attacks or how hard. Live report xlrrvwa1v71n09h6 is right
// that nothing in here aims at the Axis 84 line — `strategicValue` was gated
// behind `ally` and enemyEconWinLine returns null for the Axis — but fixing that
// is NOT what the AI is missing. Three arms, 48 games each, same seeds, measured
// with `probe-econ-denial.ts 48 all-heuristic` against the HEAD at standard@15:
//     arm                                      outcomes        peak axis income
//     baseline                                 43 allies 5 cap  59.4 (max 78)
//     rank free grabs by value, not data order 41 allies 7 cap  59.4 (max 78)
//     + income term ungated in the assault scorer 44 allies 4 cap 59.4 (max 78)
//     + germany/japan margin 1.25 -> 1.05      43 allies 5 cap  59.6 (max 78)
// Axis econ wins stayed 0/48 and the danger gate 1/48 in every arm. The metric
// is not insensitive: the same probe reads 72.9 peak and 11/48 econ wins for the
// synthetic rusher in scripts/strong-axis.ts, so it moves 13 points when Axis
// play really changes. The grab-ranking arm was traced directly — the walkover
// branch fires ~15x per game across BOTH sides and the new ranking changes the
// pick in 4 of 44 cases, so it is inert by construction.
//
// What the data says instead: median Axis income FALLS from round 2 (57, 56, 50,
// 50, 51, 49, 48, 44 by r8). The AI as Axis never expands, so "peak income" is
// the opening position plus a bump, and no mid-game target-valuation or margin
// change can move a number that is already set. The gap is the early game — the
// opening book and holding what is taken — not target choice. Treat that as a
// project of its own, and do not re-run these three.

/** Combined production of the side opposing p (Axis income when p is Allied). */
function enemyIncome(state: GameState, p: Power): number {
  return TURN_ORDER.filter((q) => isEnemy(q, p)).reduce((s, q) => s + productionLevel(state, q), 0);
}
/** The production at which p's ENEMY wins on economics, or null if they cannot.
 *  Standard rules are asymmetric — only the Axis have an economic win — so an
 *  Axis power has nothing to fear on production unless the game was created with
 *  the Allied house rule (state.alliedEconWin, live report banrukm6f4fe129o). */
function enemyEconWinLine(state: GameState, p: Power): number | null {
  if (SIDE_OF[p] === 'allies') {
    // House rule `axisEconVictory: false` removes the Axis line altogether, so
    // there is nothing for the Allies to race and `danger` must not fire. The
    // field is absent in saves written before it existed, where `?? true` is the
    // standard game — so standard play is bit-identical.
    return (state.axisEconVictory ?? true) ? ECON_WIN : null;
  }
  return state.alliedEconWin ?? null;
}
/** Strategic worth of taking `target`: the income it denies the enemy, plus a big
 *  bonus for liberating a friendly capital (restores that partner's whole economy
 *  and denies the enemy a captured production centre). */
function strategicValue(state: GameState, target: string, p: Power): number {
  let v = def(target).ipc;
  const capOwner = (Object.keys(CAPITAL_OF) as Power[]).find((q) => CAPITAL_OF[q] === target);
  if (capOwner && SIDE_OF[capOwner] === SIDE_OF[p]) v += 25;
  return v;
}

// Per-power strategy profiles (Classic is highly asymmetric — tuned from
// uploaded human-vs-AI game logs; first lesson: AI Russia attacked outward and
// lost Moscow on round 2 while UK/USA/Japan hoarded 40-70 units at home).
interface Profile {
  /** attack-power : defense-power ratio required to attack */
  margin: number;
  /** minimum land units kept in the capital at all times */
  capitalGarrison: number;
  /** defensive power: rally to the capital when threatened; attack only near home */
  defendFirst: boolean;
  /** only attack land targets within this many land steps of the capital (0 = no limit) */
  attackRadius: number;
  /** target transport fleet (sea powers grow it further when troops pile up) */
  transports: number;
  /** fraction of leftover cash spent on armor (rest on infantry) */
  armorShare: number;
}
const PROFILES: Record<Power, Profile> = {
  // Moscow must not fall: turtle, big garrison, counterattack only around the core
  russia: { margin: 1.6, capitalGarrison: 8, defendFirst: true, attackRadius: 3, transports: 0, armorShare: 0.15 },
  // the aggressor that already wins benchmarks
  // defendFirst + a bigger Berlin garrison: Germany was marching its whole army
  // into Ukraine and leaving Berlin open for an Allied walk-in (uploaded log
  // u70cz). It still attacks freely (attackRadius 0 = no leash) but keeps 6 home
  // and rallies back the moment the capital is threatened.
  germany: { margin: 1.25, capitalGarrison: 6, defendFirst: true, attackRadius: 0, transports: 1, armorShare: 0.33 },
  // island powers: real sealift, decent caution, keep the capital safe
  uk: { margin: 1.4, capitalGarrison: 5, defendFirst: false, attackRadius: 0, transports: 4, armorShare: 0.25 },
  japan: { margin: 1.25, capitalGarrison: 4, defendFirst: false, attackRadius: 0, transports: 4, armorShare: 0.33 },
  usa: { margin: 1.4, capitalGarrison: 4, defendFirst: false, attackRadius: 0, transports: 5, armorShare: 0.25 },
};

export function chooseAction(state: GameState, power: Power): Action | null {
  if (state.battle) return battleDecision(state, power);
  if (state.current !== power) return null;
  // fixed setup + fixed order: play the book in round 1 (engine-validated;
  // a rejected or exhausted book falls through to normal doctrine)
  const book = openingAction(state, power);
  if (book) return book;
  switch (state.phase) {
    case 'tech': return techRoll(state, power);
    case 'purchase': return purchase(state, power);
    case 'combatMove': return combatMove(state, power) ?? { kind: 'endPhase' };
    case 'combat': return combatPhase(state, power);
    case 'noncombat': return noncombat(state, power) ?? { kind: 'endPhase' };
    case 'mobilize': return mobilize(state, power);
    default: return null;
  }
}

// --- strength arithmetic ---
const atkVal = (u: Unit) => UNITS[u.type].attack;
const defVal = (u: Unit) => UNITS[u.type].defense;
const isCombat = (u: Unit) => u.type !== 'factory' && u.type !== 'aaGun';

function defenseOf(state: GameState, t: string, vs: Power): number {
  return terr(state, t).units
    .filter((u) => isEnemy(u.owner, vs) && isCombat(u))
    .reduce((s, u) => s + Math.max(defVal(u), 0.5), 0); // count fodder slightly
}

/** Total combat power of a side (attack value of all its land/sea/air units) —
 * a rough board-wide strength gauge used to decide when one side dominates and
 * should press for a fast finish (a faster win is a stronger player). */
function sideStrength(state: GameState, side: 'axis' | 'allies'): number {
  let s = 0;
  for (const ts of Object.values(state.territories)) {
    for (const u of ts.units) {
      if (SIDE_OF[u.owner] === side && isCombat(u)) s += Math.max(atkVal(u), 0.5);
    }
  }
  return s;
}

/** The defensive leash only binds while enemy ground is anywhere near home —
 * once the neighborhood is clear (e.g. Germany is dead), Russia may roam. */
function radiusActive(state: GameState, p: Power): boolean {
  const cap = CAPITAL_OF[p];
  const seen = new Set([cap]);
  let frontier = [cap];
  for (let d = 1; d <= 4; d++) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const n of def(cur).connections) {
        if (def(n).water || seen.has(n)) continue;
        seen.add(n);
        const nts = terr(state, n);
        if ((nts.owner !== null && isEnemy(nts.owner, p)) ||
            nts.units.some((u) => isEnemy(u.owner, p) && isCombat(u) && UNITS[u.type].domain === 'land')) {
          return true;
        }
        next.push(n);
      }
    }
    frontier = next;
  }
  return false;
}

/** Enemy ground within 2 land steps of the capital (or in it). */
function capitalThreatened(state: GameState, p: Power): boolean {
  const cap = CAPITAL_OF[p];
  if (terr(state, cap).owner !== p) return true;
  const seen = new Set([cap]);
  let frontier = [cap];
  for (let d = 1; d <= 2; d++) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const n of def(cur).connections) {
        if (def(n).water || seen.has(n)) continue;
        seen.add(n);
        if (terr(state, n).units.some((u) => isEnemy(u.owner, p) && isCombat(u) && UNITS[u.type].domain === 'land')) {
          return true;
        }
        next.push(n);
      }
    }
    frontier = next;
  }
  return false;
}

function landDistance(from: string, to: string): number {
  if (from === to) return 0;
  const seen = new Set([from]);
  let frontier = [from];
  for (let d = 1; d <= 10; d++) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const n of def(cur).connections) {
        if (def(n).water || seen.has(n)) continue;
        if (n === to) return d;
        seen.add(n);
        next.push(n);
      }
    }
    frontier = next;
  }
  return 99;
}

/** The nearest still-enemy-held enemy capital, by land distance from our own
 * capital. The army's single breakthrough objective — concentrating everyone on
 * one axis instead of spreading thin (the all-heuristic stalemate: 1000+ units
 * smeared across the front, no stack ever big enough to crack a defended line). */
function breakthroughCapital(state: GameState, p: Power): string | null {
  let best: string | null = null;
  let bestD = 99;
  for (const q of TURN_ORDER) {
    if (!isEnemy(q, p)) continue;
    const c = CAPITAL_OF[q];
    const owner = terr(state, c).owner;
    if (owner === null || !isEnemy(owner, p)) continue; // already ours/liberated
    const d = landDistance(CAPITAL_OF[p], c);
    if (d < bestD) { bestD = d; best = c; }
  }
  return best;
}

/** Greedy step from `from` to the friendly land neighbour closest (by land
 * distance) to `goal` — funnels marching units toward a single objective. */
function stepTowardGoal(state: GameState, from: string, goal: string, p: Power): string | null {
  let best: string | null = null;
  let bestD = landDistance(from, goal);
  for (const n of def(from).connections) {
    if (def(n).water || state.neutrals.includes(n) || !isFriendlySpace(state, n, p)) continue;
    const d = landDistance(n, goal);
    if (d < bestD) { bestD = d; best = n; }
  }
  return best;
}

/** Movable ground units in `t`, respecting the capital garrison floor. */
function sparesIn(state: GameState, p: Power, t: string): Unit[] {
  const ts = terr(state, t);
  const movable = ts.units.filter((u) =>
    u.owner === p && !u.movedPhase && !u.fought &&
    (u.type === 'infantry' || u.type === 'armor'));
  if (t !== CAPITAL_OF[p]) return movable;
  const all = ts.units.filter((u) =>
    u.owner === p && (u.type === 'infantry' || u.type === 'armor'));
  const keep = PROFILES[p].capitalGarrison;
  const spareCount = Math.max(0, all.length - keep);
  // This floor is a COUNT, not a defence, and that is a known limitation rather
  // than an oversight. Uploaded games lkixt49ftst45260 and 7zaui9bqk5130n1f
  // (human Axis vs AI Allies, r3 and r4): Germany massed 14 units in Karelia,
  // one move from Moscow; Russia held 21 ground units, so the floor of 8 read as
  // "13 to spare" and released 9 to retake a 3-IPC province. Moscow fell next
  // turn and the game ended on economics.
  //
  // DEAD END, do not redo (2026-11-20): making the floor threat-aware — release
  // a unit only while the garrison left behind still answers enemyPressureOn —
  // works exactly as intended and does not help. For ALL powers: capital deficit
  // 2.64 -> 1.17, capitals lost 9 -> 1 over 8 games, and decisive games 41/48 ->
  // 26 because it turtles the attackers too. Narrowed to Russia alone: Moscow
  // fell 9/16 -> 3/16 and much later (r10.8 -> r19.0), yet Axis economic wins got
  // no better — 7/16 -> 8/16, peak income 75.4 -> 79.3, tournament 41 -> 37.
  // Moscow's fall is a SYMPTOM. The Axis takes its 84 from the sprawl (south and
  // west Europe, Caucasus, East Europe, Ukraine and India each fall in 16/16),
  // so holding the capital only buys rounds while the farm continues.
  // keep infantry home for defense; armor leaves first
  return [...movable].sort((a, b) =>
    (a.type === 'armor' ? 0 : 1) - (b.type === 'armor' ? 0 : 1)).slice(0, spareCount);
}

/** The capital (where production concentrates) has no land route to any enemy
 * → the home army needs sealift. Colonies touching the enemy don't change
 * that: the UK's India border doesn't get troops out of London. */
function isSeaPower(state: GameState, p: Power): boolean {
  return distanceToEnemyByLand(state, CAPITAL_OF[p], p) >= 99;
}

/** A capital we need but cannot march to (enemy-held, island or sea-locked):
 * the reason ANY power — not just island powers — may need transports.
 * Covers liberating London for the Allies and invading Tokyo alike.
 *
 * ...but only for a power that is free to go after it. A power with a live LAND
 * border on an enemy fights that war; it does not fund an ocean invasion of a
 * capital on the far side of the world. Ungated, this handed every land power a
 * standing excuse to build boats and march toward a port, because an enemy's own
 * island capital (Tokyo) is by definition never land-reachable. Live report
 * p08zrutarm5tv6b5: in ROUND 2, with eight German armor and eight German
 * infantry staged one space from Moscow, AI Russia spent 24 of its 27 IPCs on
 * three transports and parked them in the Baltic — a German lake — because it
 * had "decided" to invade Tokyo. The crippled/dominant endgame is exempt: that
 * grind wins by massing boats against a stacked capital whatever the land map
 * looks like (the tuned Tokyo close-out depends on it). */
function sealiftCapital(state: GameState, p: Power): string | null {
  const foeSide = SIDE_OF[p] === 'allies' ? 'axis' : 'allies';
  const grindingDown = enemyIncome(state, p) <= 12 ||
    sideStrength(state, SIDE_OF[p]) >= 2 * sideStrength(state, foeSide);
  if (!isSeaPower(state, p) && !grindingDown) return null;
  for (const q of TURN_ORDER) {
    const cap = CAPITAL_OF[q];
    const owner = terr(state, cap).owner;
    if (!owner || !isEnemy(owner, p)) continue; // we only storm enemy-held capitals
    if (landDistance(CAPITAL_OF[p], cap) >= 99) return cap;
  }
  return null;
}

/** Best owned coastal territory to stage an embarkation from (nearest to `from`). */
function embarkCoast(state: GameState, p: Power, from: string): string | null {
  let best: { t: string; d: number } | null = null;
  for (const [t, ts] of Object.entries(state.territories)) {
    if (def(t).water || ts.owner !== p) continue;
    const coastal = def(t).connections.some((z) => def(z).water && !isEnemyOccupied(state, z, p));
    if (!coastal) continue;
    const d = landDistance(from, t);
    if (d >= 99) continue;
    if (!best || d < best.d) best = { t, d };
  }
  return best?.t ?? null;
}

/** Rough measure of what the enemy could throw at `t` on its very next turn:
 *  ground within marching range (armor blitzes 2) or already afloat next door,
 *  plus — only if some ground can actually get there — supporting air and shore
 *  bombardment. Air alone never takes a territory (spec §6.6: capture needs a
 *  surviving LAND unit), so a spot no enemy soldier can reach reads as zero
 *  pressure however many bombers are in the neighbourhood. */
function enemyPressureOn(state: GameState, t: string, p: Power): number {
  let ground = 0;
  let support = 0;
  // marching ground: land-only BFS out to armor's move. One turn, deliberately:
  // a two-turn horizon was measured and it made the AI build so far back that
  // decisive games fell from 12/12 to 6/12 in the all-heuristic tournament.
  const landDist = new Map<string, number>([[t, 0]]);
  let frontier = [t];
  for (let d = 1; d <= 2; d++) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const n of def(cur).connections) {
        if (def(n).water || landDist.has(n)) continue;
        landDist.set(n, d);
        next.push(n);
      }
    }
    frontier = next;
  }
  for (const [n, d] of landDist) {
    if (d === 0) continue;
    for (const u of terr(state, n).units) {
      if (!isEnemy(u.owner, p) || !isCombat(u)) continue;
      if (UNITS[u.type].domain === 'land' && UNITS[u.type].move >= d) ground += atkVal(u);
    }
  }
  // already afloat next door: cargo can come ashore, escorts can bombard it in
  for (const n of def(t).connections) {
    if (!def(n).water) continue;
    for (const u of terr(state, n).units) {
      if (!isEnemy(u.owner, p) || !isCombat(u)) continue;
      if (UNITS[u.type].domain === 'land') ground += atkVal(u);
      else if (UNITS[u.type].canBombard) support += atkVal(u);
    }
  }
  if (ground === 0) return 0;
  // air, which crosses water freely
  for (const [n, ts] of Object.entries(state.territories)) {
    if (n === t) continue;
    for (const u of ts.units) {
      if (!isEnemy(u.owner, p) || UNITS[u.type].domain !== 'air') continue;
      if (withinSteps(n, t, UNITS[u.type].move)) support += atkVal(u);
    }
  }
  return ground + support;
}

/** Defence currently standing in `t` (ours and our partners'). */
function holdStrength(state: GameState, t: string, p: Power): number {
  return terr(state, t).units
    .filter((u) => !isEnemy(u.owner, p) && isCombat(u))
    .reduce((s, u) => s + defVal(u), 0);
}

/** How badly `t` is outgunned as a complex site. A lost complex is worse than no
 *  complex: 15 IPC handed over AND a production centre planted on our own soil for
 *  the rest of the game (live report: UK built in Egypt with Germany next door in
 *  Libya, so Germany spent the rest of the match building 2 infantry a turn in
 *  Africa off it). Graded rather than a veto — a forward site we can actually
 *  garrison is still the right place to build, and refusing all of them measurably
 *  drains the AI's offence (all-heuristic tournament: decisive games 11/12 -> 7/12
 *  when this was a hard "no"). */
function factoryExposure(state: GameState, t: string, p: Power): number {
  return Math.max(0, enemyPressureOn(state, t, p) - holdStrength(state, t, p));
}

/** A worthwhile site for a new industrial complex: owned since turn start,
 * no factory yet, real income, reasonably near the enemy. (Gating the BUY on
 * defensibility too was measured and made the AI passive — decisive games
 * 11/12 -> 5/12. Siting is where exposure belongs; see mobilize().)
 *
 * DO NOT also gate this on the complex earning its keep. Tried 2026-11-19 after
 * live report nzd2kpc86h5o1ahw ("Factories in Western and Eastern Europe are
 * wasted money and moreover a gift to UK and RUS as soon as they conquered
 * them"), which is TRUE on its own terms and measurable — scripts/probe-factory-
 * sites.ts over 8 games to r20 found 84% of new complexes no closer to the front
 * than one that power already owned (mean reach gained -0.46 hops) and 32% in
 * enemy hands at the end, Germany putting 8 of 10 in West Europe and losing 9.
 * Requiring a new yard to save marching hops still made the AI worse, monotonically
 * (48 paired games, decisive of 48):
 *     no gate (this code)   40        1-hop margin   32        2-hop margin   21
 * and end-unit counts ROSE 445 -> 567: production that used to appear near the
 * front now appears at home and never arrives. Badly sited or not, the forward
 * complex is propping up logistics this AI does not otherwise have. The repair
 * belongs in movement, not in the shopping list. */
function goodFactorySite(state: GameState, p: Power): boolean {
  for (const t of state.turnStartFriendly) {
    if (def(t).water || def(t).ipc < 2) continue;
    const ts = terr(state, t);
    if (ts.owner !== p) continue;
    if (ts.units.some((u) => u.type === 'factory')) continue;
    if (distanceToEnemy(state, t, p) <= 4) return true;
  }
  return false;
}

function myTransportCount(state: GameState, p: Power): number {
  let n = 0;
  for (const ts of Object.values(state.territories)) {
    n += ts.units.filter((u) => u.owner === p && u.type === 'transport').length;
  }
  return n;
}

// --- weapons development (spec §8) ---
// Spend SURPLUS cash on research until every tech is owned — never bank IPC you
// could be turning into permanent upgrades (player insight). Reserve enough for a
// normal unit buy first, so this only consumes cash that would otherwise pile up;
// cap dice per turn so we don't dump a huge bank into one wasteful roll.
function techRoll(state: GameState, p: Power): Action {
  if (state.techs[p].length >= 6 || capitalHeldByEnemy(state, p)) return { kind: 'endPhase' };
  const RESERVE = 80; // keep a full unit buy; only a genuine hoard funds research
  const dice = Math.min(Math.floor((state.ipcs[p] - RESERVE) / 5), 10);
  return dice >= 1 ? { kind: 'rollTech', dice } : { kind: 'endPhase' };
}

// --- rockets (spec §8, tech 2) ---
// With rockets developed, an AA gun within 3 board-steps of an enemy industrial
// complex drains that power's treasury one die's worth every turn. In the Japan
// grind this caps the 8-IPC replacement stream the amphibious override is already
// out-attriting — exactly the player's "build AA guns near Japan, rockets lower
// its income every turn" twist.

/** True if `to` is within `max` board-steps of `from`, crossing sea zones —
 *  mirrors the engine's rocket-range bfsDistance (turn.ts). */
function withinSteps(from: string, to: string, max: number): boolean {
  if (from === to) return true;
  const seen = new Set([from]);
  let frontier = [from];
  for (let d = 1; d <= max; d++) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const n of def(cur).connections) {
        if (seen.has(n)) continue;
        if (n === to) return true;
        seen.add(n);
        next.push(n);
      }
    }
    frontier = next;
  }
  return false;
}

/** Enemy industrial complexes within rocket range (3) of one of p's AA guns. */
function rocketStrike(state: GameState, p: Power): Action | null {
  if (!state.techs[p].includes('rockets') || state.rocketsFiredThisTurn) return null;
  const guns = Object.entries(state.territories)
    .filter(([, ts]) => ts.units.some((u) => u.owner === p && u.type === 'aaGun'))
    .map(([t]) => t);
  if (guns.length === 0) return null;
  let best: { from: string; target: string; ipc: number } | null = null;
  for (const [t, ts] of Object.entries(state.territories)) {
    if (def(t).water) continue;
    if (!ts.units.some((u) => u.type === 'factory' && isEnemy(u.owner, p))) continue;
    const from = guns.find((g) => withinSteps(g, t, 3));
    if (!from) continue;
    const ipc = def(t).ipc; // hit the richest reachable complex
    if (!best || ipc > best.ipc) best = { from, target: t, ipc };
  }
  return best ? { kind: 'rocketAttack', from: best.from, target: best.target } : null;
}

/** Do we already own an AA gun within rocket range of an enemy complex? */
function hasRocketBattery(state: GameState, p: Power): boolean {
  const targets = Object.entries(state.territories)
    .filter(([t, ts]) => !def(t).water && ts.units.some((u) => u.type === 'factory' && isEnemy(u.owner, p)))
    .map(([t]) => t);
  for (const [g, ts] of Object.entries(state.territories)) {
    if (!ts.units.some((u) => u.owner === p && u.type === 'aaGun')) continue;
    if (targets.some((t) => withinSteps(g, t, 3))) return true;
  }
  return false;
}

/** Can we place an AA gun (at a forward complex) within rocket range of an
 *  enemy complex this turn? */
function canSiteRocketBattery(state: GameState, p: Power): boolean {
  const targets = Object.entries(state.territories)
    .filter(([t, ts]) => !def(t).water && ts.units.some((u) => u.type === 'factory' && isEnemy(u.owner, p)))
    .map(([t]) => t);
  return state.turnStartFactories.some((f) =>
    terr(state, f).owner === p &&
    !terr(state, f).units.some((u) => u.type === 'aaGun') &&
    targets.some((t) => withinSteps(f, t, 3)));
}

// --- purchase (spec §9.1) ---
function purchase(state: GameState, p: Power): Action {
  let cash = state.ipcs[p];
  if (cash < 3) return { kind: 'endPhase' };
  const prof = PROFILES[p];
  // In the crippled-enemy grind, a fight-to-the-death amphibious assault on a
  // dense defence-2 stack is a LOSING trade for infantry (attack 1) but a
  // winning one for armor (attack 3). Shift the buy hard toward armor so the
  // waves actually crack the capital instead of feeding the grinder (observed:
  // 41 successful infantry landings on Tokyo, yet its stack grew 22->39).
  const grind = SIDE_OF[p] === 'allies' && enemyIncome(state, p) <= 12;
  const armorShare = grind ? 0.9 : prof.armorShare;
  // never buy what can't be placed (live report: blockaded Japan bought
  // transports every turn and forfeited them — its only port was enemy-held)
  if (state.turnStartFactories.length === 0) return { kind: 'endPhase' };
  // A usable port is OPEN water — a sea zone that connects onward to other sea
  // zones. A landlocked lake (the Caspian) is a dead end: transports built there
  // can never reach a front, so don't count it as sea-placeable (live report:
  // Russia kept buying transports and stranding them on the Caspian).
  const openSea = (z: string) => def(z).water && def(z).connections.some((n) => def(n).water);
  const seaPlaceable = state.turnStartFactories.some((t) =>
    def(t).connections.some((z) => openSea(z) && !isEnemyOccupied(state, z, p)));
  // don't buy what can't deploy: a huge home stockpile means production is
  // outpacing sealift/fronts — bank the cash for land units, but KEEP buying
  // transports, which are the only thing that drains the pile (live report:
  // the USA banked 411 IPCs while London sat enemy-held with 2 defenders)
  const homePile = terr(state, CAPITAL_OF[p]).units
    .filter((u) => u.owner === p && UNITS[u.type].domain === 'land' && u.type !== 'factory').length;
  const order: Partial<Record<UnitType, number>> = {};
  const buy = (t: UnitType, n: number) => {
    const cost = UNITS[t].cost - (state.techs[p].includes('industrialTechnology') ? 1 : 0);
    const k = Math.min(n, Math.floor(cash / cost));
    if (k > 0) { order[t] = (order[t] ?? 0) + k; cash -= k * cost; }
  };
  // sealift: keep the profile's fleet, and GROW it while troops pile up at home
  // (log lesson: a fixed 2-boat shuttle left 40-70 units stranded in capitals).
  // ANY power builds boats when an enemy-held capital is sea-only reachable —
  // live report: Russia banked 155 IPCs while Japan held London with 2 units.
  const seaOnlyCapital = sealiftCapital(state, p);
  // ...but only if the landing could ever happen. Building an invasion fleet for
  // a capital we cannot storm is the most expensive way to do nothing.
  //
  // Live game l3s5k9x5bp0pqg8i (human Japan, 2026-07-26, reported as "Germany
  // wasn't pulling its weight" and surrendered as a stalemate): AI Germany bought
  // ELEVEN transports over 12 rounds -- ~88 IPC, about two and a half turns of
  // its entire national income -- because London is sea-only reachable, so the
  // rule below scaled its fleet to its whole land army. London held 17 defenders
  // the whole time, so the amphibious commit never cleared 1.4:1 and the fleet
  // never landed: it ended as six EMPTY boats in the East Mediterranean while the
  // German army sat in West Europe. Germany's income never moved off its opening
  // 32 in twelve rounds, because the cash that should have gone east against
  // Russia -- the front it could actually win -- went into boats instead.
  //
  // A full fleet lands 2 units per boat and realistic cargo is infantry (attack
  // 1), so an all-in wave is worth roughly 2 * cap attack power. If that cannot
  // clear the beach at our own margin, scale sealift back to the profile's fleet.
  // The crippled/dominant endgame is exempt: that grind wins by attrition
  // regardless of odds (the tuned Tokyo close-out depends on massing boats
  // against a stacked capital), so it must keep building them.
  const foeSide = SIDE_OF[p] === 'allies' ? 'axis' : 'allies';
  const outmatch = sideStrength(state, SIDE_OF[p]) >= 2 * sideStrength(state, foeSide);
  const grindingDown = enemyIncome(state, p) <= 12 || outmatch;
  const stormable = !seaOnlyCapital ? false
    : grindingDown || defenseOf(state, seaOnlyCapital, p) * prof.margin <= 2 * 15;
  // Is sealift how this power reaches the war at all? For an island/ocean power
  // yes; for Germany, with a land route east to Russia, no. Gates every rule that
  // would otherwise convert a surplus into boats.
  const sealiftIsOurRoute = isSeaPower(state, p) || stormable;
  if (seaPlaceable && ((prof.transports > 0 && isSeaPower(state, p)) || seaOnlyCapital)) {
    // Scale sealift to the army that needs moving. When the only enemy left is
    // sea-locked (e.g. just Japan, across the ocean), a huge idle land army is
    // worthless until ferried — so build boats toward the WHOLE army's need, not
    // just the capital pile (John's rule: always deploy resources, never let a
    // 200-unit stack sit idle in West Europe). Diverting idle troops' cash to
    // sealift is strictly good — they do nothing until they can reach the front.
    let landUnits = 0;
    for (const ts2 of Object.values(state.territories)) {
      landUnits += ts2.units.filter((u) => u.owner === p && UNITS[u.type].domain === 'land' && isCombat(u)).length;
    }
    const cap = stormable ? 15 : 9;
    // A clogged capital only justifies more boats if boats are how this power
    // reaches the war. Germany has a land route east to Russia — its pile should
    // march, not sail — so a home pile must not buy it a fleet either.
    const target = Math.min(cap, Math.max(
      prof.transports,
      stormable ? Math.ceil(landUnits / 8) : 0,
      sealiftIsOurRoute ? Math.ceil(homePile / 5) : 0,
    ));
    buy('transport', Math.max(0, target - myTransportCount(state, p)));
  }
  // Escorts: a transport fleet without warships is free kills for enemy air
  // (live reports: 41% of AI transports sat unescorted+threatened at r30; every
  // power averaged ~0-1 warships while running boats — "Japan needs a fleet").
  // Keep roughly 1 warship per 3 transports afloat; battleships when rich (they
  // also shore-bombard), subs as the cheap screen otherwise.
  //
  // This ratio cannot be the answer to "my new boats were born unguarded"
  // (report v6eu4xwnyw68q47g), and it is worth knowing why before anyone tries:
  // purchase runs BEFORE movement, so at buy time the fleet is still sitting in
  // its home port and the escort count looks fine. The warship that was supposed
  // to cover the new boats is one the power already owns — it just sails away an
  // hour later. Holding one of them back is navalAttack's job, not this one's.
  if (seaPlaceable) {
    const trn = myTransportCount(state, p);
    if (trn > 0) {
      let warships = 0;
      for (const ts2 of Object.values(state.territories)) {
        warships += ts2.units.filter((u) =>
          u.owner === p && UNITS[u.type].domain === 'sea' && u.type !== 'transport').length;
      }
      const want = Math.ceil(trn / 3);
      if (warships < want) {
        if (cash >= UNITS.battleship.cost + 16) buy('battleship', 1); // rich: bombard support too
        else buy('submarine', Math.min(2, want - warships));
      }
    }
  }
  // a rich power plants forward complexes instead of ferrying everything from
  // home (the real fix for stockpiled cash — live: USSR banked 263, Japan 60,
  // both at the fleet cap). The set's four spares are shared by all five powers
  // (NEW_COMPLEX_LIMIT), and the engine refuses the order once they are gone; this
  // used to count four PER POWER off its own board scan, so the five AI seats
  // between them could plant twenty.
  if (cash >= 30 && newComplexSlotsLeft(state) > 0 && goodFactorySite(state, p)) {
    buy('factory', 1);
  }
  // Endgame rocket battery: with rockets developed and the enemy crippled, an AA
  // gun at a forward complex within range of its industrial heart drains income
  // every turn — choking the replacement stream the amphibious grind out-attrites.
  if (SIDE_OF[p] === 'allies' && enemyIncome(state, p) <= 12 && state.techs[p].includes('rockets')
      && !hasRocketBattery(state, p) && canSiteRocketBattery(state, p)) {
    buy('aaGun', 1);
  }
  // Bottled up: no complex we can put ships in, and no complex with a land route
  // to any enemy — so every ground unit bought is a statue. Live report: with the
  // North Sea German-held the UK kept buying infantry until 80 of them sat in
  // London doing nothing while Russia faced Germany alone. Aircraft are the only
  // pieces that deploy themselves off a shut-in island: fighters (move 4) can
  // break the fleet that closed the port and still defend the capital at 4,
  // bombers (move 6) reach the enemy's factories. Buy air until the lanes reopen.
  const landFront = state.turnStartFactories.some((t) => distanceToEnemyByLand(state, t, p) < 99);
  if (!seaPlaceable && !landFront && cash >= UNITS.fighter.cost) {
    if (cash >= UNITS.bomber.cost + UNITS.fighter.cost) buy('bomber', 1); // never crowds out a fighter
    buy('fighter', 99);
    if (homePile < 35) buy('infantry', 99); // small change still buys home defence
    if (Object.keys(order).length > 0) return { kind: 'purchase', order };
  }
  if (homePile > 35) {
    // The capital is clogged: production is outrunning logistics. Don't keep
    // stuffing the capital (game-log lesson: 161 units parked in Moscow), but
    // NEVER bank the leftover either — idle IPC is pure waste (John's rule: always
    // deploy resources). Buy what forward factories can absorb, then spend ALL
    // remaining cash on TRANSPORTS, which are the real bottleneck — they drain the
    // pile to the front. Only if landlocked (no transports buildable) fall through
    // to more units, since a unit still beats banked cash.
    let forwardCapacity = 0;
    for (const t of state.turnStartFactories) {
      if (t === CAPITAL_OF[p]) continue;
      const pile = terr(state, t).units
        .filter((u) => u.owner === p && UNITS[u.type].domain === 'land' && u.type !== 'factory').length;
      if (pile >= 20) continue;
      const f = terr(state, t).units.find((u) => u.type === 'factory' && u.owner === p);
      forwardCapacity += f?.factoryLimited ? Math.max(1, def(t).ipc) : 8;
    }
    const armorCap = grind ? forwardCapacity : Math.floor(forwardCapacity / 3);
    buy('armor', Math.min(armorCap, Math.floor((cash * armorShare) / UNITS.armor.cost)));
    const already = (order.armor ?? 0);
    buy('infantry', Math.max(0, forwardCapacity - already));
    // Soak the surplus into sealift only when sealift is how we reach the war.
    // Ungated, this was the biggest single drain: a land power with a clogged
    // capital converted every spare IPC into boats it could never use (game
    // l3s5k9x5bp0pqg8i -- Germany, ~88 IPC of transports, six left empty in the
    // East Med). For a land power the surplus falls through to infantry below,
    // which can actually walk to the front.
    if (seaPlaceable && sealiftIsOurRoute) buy('transport', 99);
    if (cash >= UNITS.infantry.cost) buy('infantry', 99); // surplus → units, never bank
    if (Object.keys(order).length === 0) return { kind: 'endPhase' };
    return { kind: 'purchase', order };
  }
  if (!prof.defendFirst && cash >= 27) buy('fighter', 1); // one quality piece when rich
  buy('armor', Math.floor((cash * armorShare) / UNITS.armor.cost));
  buy('infantry', 99); // the rest on infantry
  if (Object.keys(order).length === 0) return { kind: 'endPhase' };
  return { kind: 'purchase', order };
}

// --- combat movement ---
function combatMove(state: GameState, p: Power): Action | null {
  // 0.0) reclaim our OWN captured capital before anything else — it is
  // existential: a power earns nothing while its capital is enemy-held, and (for
  // the Axis) it is half the enemy's military-victory condition. Commit the
  // adjacent land force at near-even odds, AHEAD of transport shuffling and rear
  // walkovers, so nearby units mass on the capital instead of wandering off
  // (uploaded game hhztzo: a fallen Berlin was never counter-attacked while
  // West US/Mexico/Panama churned for 15 rounds). A sea-locked capital with no
  // adjacent land force falls through to the transport/sealift path below.
  const myCap = CAPITAL_OF[p];
  const capTs = terr(state, myCap);
  if (capTs.owner !== null && capTs.owner !== p && isEnemy(capTs.owner, p)) {
    const defense = defenseOf(state, myCap, p);
    const committed = capTs.units.filter((u) => u.owner === p && isCombat(u))
      .reduce((s, u) => s + Math.max(atkVal(u), 0.5), 0);
    const from = new Map<string, Unit[]>();
    let reinf = 0;
    for (const n of def(myCap).connections) {
      if (def(n).water) continue;
      const units = sparesIn(state, p, n);
      if (units.length > 0) { from.set(n, units); reinf += units.reduce((s, u) => s + Math.max(atkVal(u), 0.5), 0); }
    }
    const air = airSupport(state, p, myCap);
    const airStr = air.reduce((s, a) => s + atkVal(a.unit), 0);
    const ratio = defense > 0 ? (committed + reinf + airStr) / defense : 99;
    if (from.size > 0 && ratio >= 0.9) {
      const next = [...from.entries()][0];
      return { kind: 'move', unitIds: next[1].map((u) => u.id), path: [next[0], myCap] };
    }
  }
  // 0) transports: assault, sail toward a beach, or pick up troops
  const tp = transportPlay(state, p, 'combatMove');
  if (tp) return tp;
  const prof = PROFILES[p];
  const leashed = prof.attackRadius > 0 && radiusActive(state, p);
  // 0.5) navy: clear adjacent enemy fleets when favorable — without this,
  // blockades are never broken and sealift dies on the vine (live report:
  // a 2-defender enemy-held London that no ally could reach)
  const naval = navalAttack(state, p);
  if (naval) return naval;
  // 1) walkover: grab an adjacent unowned-by-us, undefended enemy territory with one spare unit
  for (const [t, ts] of Object.entries(state.territories)) {
    if (def(t).water) continue;
    if (!ts.units.some((u) => u.owner === p)) continue;
    const movable = sparesIn(state, p, t);
    if (movable.length === 0) continue;
    for (const n of def(t).connections) {
      if (def(n).water || state.neutrals.includes(n)) continue;
      if (leashed && landDistance(CAPITAL_OF[p], n) > prof.attackRadius) continue;
      const nts = terr(state, n);
      const enemyLand = nts.owner !== null && isEnemy(nts.owner, p);
      if (!enemyLand) continue;
      if (nts.units.some((u) => isEnemy(u.owner, p) && isCombat(u))) continue;
      // never strip the last defender from a frontier territory — pulling the
      // lone garrison for the next grab is how West Europe changed hands 8
      // times in one uploaded game (the revolving door)
      const bordersEnemy = def(t).connections.some((m) => {
        if (def(m).water) return false;
        const mts = terr(state, m);
        return (mts.owner !== null && isEnemy(mts.owner, p)) ||
          mts.units.some((u) => isEnemy(u.owner, p) && isCombat(u));
      });
      if (movable.length <= (bordersEnemy ? 1 : 0)) continue;
      // send cheap infantry to grab an undefended territory; keep armor (attack 3,
      // cost 5) massed for real attacks instead of parking it alone in a rear grab
      // where 2 inf + a fighter destroy it for a losing-for-us trade (live report:
      // "leaving Fighters and/or Armors alone ... is really bad play").
      const spare = movable.find((u) => u.type === 'infantry') ?? movable[0];
      return { kind: 'move', unitIds: [spare.id], path: [t, n] };
    }
  }
  // 2) favorable assault: commit adjacent ground (then supporting air), one
  // stack per call, to the most favorable defended neighbor. Units ALREADY
  // committed count toward the attack, and so do fighters/bombers in range —
  // without air in the evaluation the AI never sees a favorable attack against
  // a properly defended border and just stockpiles.
  // Allied income-denial: prefer targets that strip Axis production or liberate a
  // capital, and (when Axis is closing on the economic victory) accept worse odds
  // to contest it rather than racing easy low-value grabs.
  const ally = SIDE_OF[p] === 'allies';
  // Income denial is no longer Allies-only: with the Allied economic-victory
  // house rule on, the Axis have a production line to defend too, and the same
  // nine-point warning band applies to whoever is being raced.
  const econLine = enemyEconWinLine(state, p);
  const danger = econLine != null && enemyIncome(state, p) >= econLine - 9;
  // Press a winning position: a faster win is a stronger player. When our side's
  // total combat power dominates the enemy's, stop waiting for cautious 1.4:1
  // odds — commit at near-even and close the game out instead of letting a won
  // position drag (the round-cap stalemates are just nobody pressing the edge).
  const myPow = sideStrength(state, SIDE_OF[p]);
  const foePow = sideStrength(state, ally ? 'axis' : 'allies');
  const dominance = foePow > 0 ? myPow / foePow : 99;
  const pressFactor = dominance >= 2 ? 0.6 : dominance >= 1.5 ? 0.8 : 1;
  const effMargin = Math.max(0.85, (danger ? prof.margin * 0.75 : prof.margin) * pressFactor);
  let best: {
    target: string; from: Map<string, Unit[]>;
    air: { unit: Unit; at: string }[]; ratio: number; score: number;
  } | null = null;
  for (const [target, ts] of Object.entries(state.territories)) {
    if (def(target).water || state.neutrals.includes(target)) continue;
    if (leashed && landDistance(CAPITAL_OF[p], target) > prof.attackRadius) continue;
    const enemyHeld = (ts.owner !== null && isEnemy(ts.owner, p)) ||
      ts.units.some((u) => isEnemy(u.owner, p) && isCombat(u));
    if (!enemyHeld) continue;
    const defense = defenseOf(state, target, p);
    if (defense === 0) continue; // handled as walkover above
    const committed = ts.units
      .filter((u) => u.owner === p && isCombat(u))
      .reduce((s, u) => s + Math.max(atkVal(u), 0.5), 0);
    const from = new Map<string, Unit[]>();
    let reinforcements = 0;
    for (const n of def(target).connections) {
      if (def(n).water) continue;
      const units = keepGarrison(state, p, n, sparesIn(state, p, n), target);
      if (units.length > 0) {
        from.set(n, units);
        reinforcements += units.reduce((s, u) => s + Math.max(atkVal(u), 0.5), 0);
      }
    }
    const air = airSupport(state, p, target);
    const airStrength = air.reduce((s, a) => s + atkVal(a.unit), 0);
    if (from.size === 0 && (committed === 0 || air.length === 0)) continue; // nothing to send
    const ratio = (committed + reinforcements + airStrength) / defense;
    // Retaking your OWN captured capital is existential and trumps everything:
    // while an enemy holds it you earn nothing and (for the Axis) it is half the
    // enemy's military-victory condition. Worth a near-even gamble, and ranked
    // above any other target — without this AI Germany ignored a fallen Berlin
    // and scattered into pointless rear raids (uploaded game hhztzo: Berlin
    // never once counter-attacked while West US/Mexico/Panama churned for rounds).
    const reclaim = target === CAPITAL_OF[p];
    const tgtMargin = reclaim ? Math.min(effMargin, 0.9) : effMargin;
    // rank favorable attacks by odds plus (for Allies) the income/capital value
    // taken — so they go for the territory that hurts the Axis economy most
    const score = ratio + (ally ? 0.1 * strategicValue(state, target, p) : 0) + (reclaim ? 100 : 0);
    if (ratio >= tgtMargin && (!best || score > best.score)) best = { target, from, air, ratio, score };
  }
  if (best) {
    // ground waves first; once the ground is in, fly the air support
    const next = [...best.from.entries()][0];
    if (next) {
      const [fromT, units] = next;
      return { kind: 'move', unitIds: units.map((u) => u.id), path: [fromT, best.target] };
    }
    const committedHere = terr(state, best.target).units.some((u) => u.owner === p && u.fought);
    if (committedHere && best.air.length > 0) {
      const a = best.air[0];
      const range = airRange(state, a.unit) - a.unit.movesUsed;
      const path = airPath(state, a.at, best.target, range, false);
      if (path) return { kind: 'move', unitIds: [a.unit.id], path };
    }
  }
  return null;
}

/** The assault's share of the walkover step's last-defender rule.
 *
 *  The walkover above refuses to pull the lone garrison out of a frontier square
 *  for the next free grab ("the revolving door": West Europe changed hands 8
 *  times in one uploaded game). The ASSAULT branch had no such rule — it gathered
 *  `sparesIn` from every neighbour of the target and sent all of it — so Germany
 *  fed its own income squares into attacks and left them at zero. Measured on the
 *  clean build, 3 games: Germany emptied one of its own income squares for an
 *  assault 35 times, Japan 16, Russia 44, and in 42 of those 51 Axis cases the
 *  square was still reachable by some OTHER enemy once the target fell. The
 *  turn-end audit (scripts/probe-axis-expansion.ts) is the other half of the
 *  picture: 55% of Axis income square-turns end with <=1 defender and an enemy
 *  next door, and over half of those squares are gone before the Axis plays again.
 *
 *  Narrow on purpose, because every previous attempt at this complaint REFUSED
 *  something and cost decisiveness monotonically (see sparesIn and holdTheIncome):
 *    - income squares only, never the capital (sparesIn already floors that);
 *    - only when the attack would leave LITERALLY nothing, not to reach a floor;
 *    - only when the square stays enemy-reachable after `target` falls — if the
 *      target was its only threat, taking it IS the defence and we send the lot;
 *    - we keep the unit that costs the attack least (lowest attack value), so the
 *      price is one infantry's worth of offence, not an armour's. */
function keepGarrison(state: GameState, p: Power, from: string, movers: Unit[],
                      target: string): Unit[] {
  if (movers.length === 0) return movers;
  if (def(from).ipc <= 0 || from === CAPITAL_OF[p]) return movers;
  const land = terr(state, from).units.filter((u) =>
    u.owner === p && isCombat(u) && UNITS[u.type].domain === 'land');
  const leaving = movers.filter((u) => UNITS[u.type].domain === 'land').length;
  if (land.length - leaving > 0) return movers;
  // Would anything still be able to walk in once `target` is ours? Enemy shipping
  // next door counts: a coastal square with no garrison is an amphibious gift
  // (live report sflg7syibomzgz5l, West Europe).
  const stillExposed = def(from).connections.some((m) => {
    if (m === target) return false;
    if (def(m).water) {
      return terr(state, m).units.some((u) =>
        isEnemy(u.owner, p) && UNITS[u.type].domain === 'sea');
    }
    const mts = terr(state, m);
    return mts.units.some((u) =>
      isEnemy(u.owner, p) && isCombat(u) && UNITS[u.type].domain === 'land');
  });
  if (!stillExposed) return movers;
  const keep = [...movers].sort((a, b) => atkVal(a) - atkVal(b) || defVal(b) - defVal(a))[0];
  return movers.filter((u) => u.id !== keep.id);
}

/** Is `t` a place our aircraft would be caught without a screen? True only when
 *  we have no ground unit of our own standing there AND an enemy can actually
 *  reach it — by land next door, or by putting troops ashore from an adjacent
 *  sea zone. The sea half is the one the old test missed, and it is how a
 *  coastal airfield like West Europe actually falls (live report
 *  sflg7syibomzgz5l). An empty deep-rear square is NOT exposed: nothing can
 *  get at it, so there is no reason to move off it. */
function airParkExposed(state: GameState, t: string, p: Power): boolean {
  if (def(t).water) return false;
  const screened = terr(state, t).units.some((x) =>
    x.owner === p && isCombat(x) && UNITS[x.type].domain === 'land');
  if (screened) return false;
  return def(t).connections.some((m) =>
    def(m).water
      ? terr(state, m).units.some((x) => isEnemy(x.owner, p) && UNITS[x.type].domain === 'sea')
      : terr(state, m).units.some((x) =>
          isEnemy(x.owner, p) && isCombat(x) && UNITS[x.type].domain === 'land'));
}

/** Can an air unit at `from` with `budget` left still reach friendly LAND?
 *  The land half of hasLandingSpot — a plane that can do this needs no deck. */
function canReachFriendlyLand(state: GameState, from: string, budget: number): boolean {
  if (budget < 0) return false;
  const dist = airDistances(state, from, true);
  for (const t of state.turnStartFriendly) {
    if (def(t).water) continue;
    const d = dist.get(t);
    if (d !== undefined && d <= budget) return true;
  }
  return false;
}

/** Fighter seats our side will have in `zone` once the strike lands: two per
 *  carrier, less the fighters already parked there. navalAttack sends the ships
 *  first and flies the air in behind them, so a carrier still staging within
 *  sailing range will be on station when the planes arrive — count it, or the
 *  seat check would veto the very strike the carrier is sailing to support.
 *  `grounded` is the hulls the strike has decided NOT to send (escorts reserved
 *  over our own transports): they are unmoved and in range, so they look exactly
 *  like a carrier sailing to support — and they are never coming. Counting them
 *  reopens the drowned-fighter bug from the other side, and then the noncombat
 *  carrier rescue sails the escort out to save the planes and the transports are
 *  bare after all. */
function deckSeatsAt(state: GameState, p: Power, zone: string, grounded: ReadonlySet<number>): number {
  const side = SIDE_OF[p];
  const here = terr(state, zone).units;
  let carriers = here.filter((u) => u.type === 'carrier' && SIDE_OF[u.owner] === side).length;
  const near = new Set<string>([zone]);
  for (const n1 of def(zone).connections) {
    if (!def(n1).water) continue;
    near.add(n1);
    for (const n2 of def(n1).connections) if (def(n2).water) near.add(n2);
  }
  for (const z of near) {
    if (z === zone) continue;
    carriers += terr(state, z).units.filter((u) =>
      u.owner === p && u.type === 'carrier' && !u.movedPhase && !u.fought &&
      !grounded.has(u.id)).length;
  }
  const fighters = here.filter((u) => u.type === 'fighter' && SIDE_OF[u.owner] === side).length;
  return carriers * 2 - fighters;
}

/** Own fighters/bombers that could join an attack on `target` and still get home. */
const NO_HULLS: ReadonlySet<number> = new Set();
function airSupport(state: GameState, p: Power, target: string,
                    grounded: ReadonlySet<number> = NO_HULLS): { unit: Unit; at: string }[] {
  const out: { unit: Unit; at: string }[] = [];
  // A strike that ENDS AT SEA has a hard seat limit, and hasLandingSpot cannot
  // see it: that helper answers one plane at a time and documents the gap
  // itself — "Carrier-meet is approximated by carrier reach, ignoring future
  // capacity races". So every fighter looks at the same deck and every one is
  // told yes. Live report v6eu4xwnyw68q47g: Japan sent a carrier and FOUR
  // fighters to the Hawaii sea zone, a deck seats two, and the log duly reads
  // "japan fighter lost at sea (no carrier space)" — a plane lost with no shot
  // fired at it. fightersStranded() already stops us choosing that carrier as a
  // casualty; nothing stopped us overloading it in the first place.
  const atSea = def(target).water;
  let seats = atSea ? deckSeatsAt(state, p, target, grounded) : Number.POSITIVE_INFINITY;
  for (const [t, ts] of Object.entries(state.territories)) {
    for (const u of ts.units) {
      if (u.owner !== p || UNITS[u.type].domain !== 'air' || u.fought || u.movedPhase) continue;
      const budget = airRange(state, u) - u.movesUsed;
      const path = airPath(state, t, target, budget, false);
      if (!path) continue;
      const after = budget - (path.length - 1);
      if (!hasLandingSpot(state, u, target, after)) continue;
      // A fighter that can still reach friendly land flies home under its own
      // power; one that cannot is committing to a deck, and decks fill up.
      if (atSea && u.type === 'fighter' && !canReachFriendlyLand(state, target, after)) {
        if (seats <= 0) continue;
        seats--;
      }
      out.push({ unit: u, at: t });
      if (out.length >= 4) return out; // enough support; keep some air home
    }
  }
  return out;
}

/** One fleet engagement per call: warships within sailing range (2 zones)
 * CONCENTRATE on an enemy-held sea zone, with carrier air counted and flown
 * in after the ships — the AI's Pearl Harbor (a player demonstrated the
 * scattered-fleet strike; the old doctrine could only use adjacent ships
 * and no aircraft, so massing was impossible). */
function navalAttack(state: GameState, p: Power): Action | null {
  const prof = PROFILES[p];
  // Where this turn's bought transports will be born, if any. They are not on
  // the board yet, so the escort guard below has to be told about them.
  const berth = newBoatPort(state, p);
  // EVERY viable target, scored — not the first one the territory file happens
  // to list. This loop used to `return` the moment a zone cleared the strength
  // margin, so the choice of war was made by `Object.entries` ordering.
  // east-canada-sea-zone sits early, so Germany opened by throwing two
  // fighters, a bomber and a submarine across the Atlantic at a single UK
  // transport, stranding the air (live reports 3req4u5j940wj9z6 and
  // vfely20um9bjv2dv: "its movements are almost random ... Japan capturing East
  // Canada, FROM THE ATLANTIC side!!"). Measured before the change: 31.5% of
  // naval strikes were 3+ hops, and 34.2% of air strikes flew at a target worth
  // less than the aircraft committed to it.
  const candidates: {
    zone: string; ts: GameState['territories'][string];
    from: { path: string[]; ships: Unit[] }[];
    air: { unit: Unit; at: string }[];
    shipsHere: number; score: number;
  }[] = [];
  for (const [zone, ts] of Object.entries(state.territories)) {
    if (!def(zone).water) continue;
    const enemies = ts.units.filter((u) => isEnemy(u.owner, p) && isCombat(u) && UNITS[u.type].domain !== 'land');
    if (enemies.length === 0) continue;
    const defense = enemies.reduce((s, u) => s + Math.max(defVal(u), 0.5), 0);
    // Count our OWN air already flown into this zone as committed strength.
    // Flying into a hostile space sets `fought`, which drops the plane out of
    // airSupport() — so without this the ratio COLLAPSED after the first
    // fighter went in and the rest of the strike stayed home, leaving one
    // plane alone against a fleet ("leaving Fighters and/or Armors alone ...
    // is really bad play").
    const shipsHere = ts.units
      .filter((u) => u.owner === p && isCombat(u) && UNITS[u.type].domain === 'sea')
      .reduce((s, u) => s + Math.max(atkVal(u), 0.5), 0);
    const committed = ts.units
      .filter((u) => u.owner === p && isCombat(u) && UNITS[u.type].domain !== 'land')
      .reduce((s, u) => s + Math.max(atkVal(u), 0.5), 0);
    // staging zones within 2 sailing moves (intermediates must be clear —
    // ships cannot pass through enemy-occupied zones)
    const stage = new Map<string, number>([[zone, 0]]);
    for (const n1 of def(zone).connections) {
      if (!def(n1).water || stage.has(n1)) continue;
      if (!canalOpen(state, n1, zone, p)) continue;
      stage.set(n1, 1);
    }
    for (const [n1, d1] of [...stage.entries()]) {
      if (d1 !== 1 || isEnemyOccupied(state, n1, p)) continue; // can't sail THROUGH hostiles
      for (const n2 of def(n1).connections) {
        if (!def(n2).water || stage.has(n2)) continue;
        if (!canalOpen(state, n2, n1, p)) continue;
        stage.set(n2, 2);
      }
    }
    const from: { path: string[]; ships: Unit[] }[] = [];
    // Hulls this strike is leaving at home on escort duty. The seat count below
    // must not promise the air a deck that is staying in port.
    const grounded = new Set<number>();
    let reinforcements = 0;
    for (const [z, d] of stage) {
      if (d === 0) continue;
      const ships = terr(state, z).units.filter((u) =>
        u.owner === p && !u.movedPhase && !u.fought && u.cargo.length === 0 &&
        (u.type === 'battleship' || u.type === 'submarine' || u.type === 'carrier'));
      if (ships.length === 0) continue;
      // Never strip the last escort off our own transports to make up a strike.
      // A transport defends at 1, so an unescorted one is a free kill for a
      // single enemy plane — and for Japan the transports ARE the war effort.
      // Live report v6eu4xwnyw68q47g: Japan sailed both battleships, the carrier
      // and the sub to Hawaii on round 1, and on the reply one USA fighter sank
      // BOTH transports sitting at home in the Japan sea zone. "Dont leave
      // Transports unprotected as they are the only units Japan can go on the
      // war shipping troops to mainland." The escort-duty rule in noncombat
      // cannot repair this: it only moves warships that are still idle, and by
      // then every one of them is away at the battle.
      //
      // The same goes for transports BOUGHT this turn, which is the other half
      // of that report: Japan's fleet was still at home when the strike was
      // assembled, so the guard above saw an empty-looking zone, sailed every
      // warship to Hawaii, and mobilize then placed the two new transports into
      // a bare Japan sea zone for the same single fighter to sink. Placement
      // happens after noncombat, so a reserve made HERE is the last chance:
      // nothing later in the turn can put an escort over them.
      let sendable = ships;
      const willHoldBoats = z === berth ||
        terr(state, z).units.some((u) => u.owner === p && u.type === 'transport');
      if (willHoldBoats) {
        const escorts = terr(state, z).units.filter((u) =>
          u.owner === p && UNITS[u.type].domain === 'sea' && u.type !== 'transport').length;
        if (escorts - ships.length < 1) {
          // WHICH ship stays matters twice over. A battleship is the best
          // screen on the board (defends at 4), and a carrier is the worst one
          // to hold back, because the fighters already committed to the strike
          // are counting on its deck to land on — reserving the carrier first
          // merely swaps drowned transports for drowned aircraft.
          const keeper = { battleship: 3, submarine: 2, carrier: 1 } as Record<string, number>;
          const order = [...ships].sort((a, b) => (keeper[a.type] ?? 0) - (keeper[b.type] ?? 0));
          sendable = order.slice(0, order.length - 1);
        }
      }
      // MEASURED COST OF THIS GUARD, so nobody re-opens the question from the
      // 16-game row alone. 4490e6f recorded that Moscow went from "held 16/16"
      // to "held 14/16" and could not say which of its two fixes did it. The
      // attribution run (128 games/arm, seeds 9000+17i, each fix reverted in
      // turn, worktree pinned at 4490e6f):
      //
      //   arm                      allies  Moscow falls   rate
      //   neither  (= standard@8)    107        4         3.1%
      //   escort guard only          115        9         7.0%
      //   deck seats only            101        6         4.7%
      //   both     (= standard@9)    107       11         8.6%
      //
      // So THIS guard is the larger half: +3.9pp of the +5.5pp, with the deck
      // seats adding +1.6pp and the two exactly additive (no interaction).
      // Read the honest version, though: Fisher two-sided against @8 is
      // p = 0.254 for this arm alone and p = 0.108 for the pair, and the 95%
      // CI on the combined difference [-0.2pp, +11.2pp] still grazes zero. It
      // is a real-looking trend, not an established effect; ~176 games/arm
      // would settle it.
      //
      // KEPT anyway, deliberately: allied wins are IDENTICAL either way
      // (107/128 at @8 and at @9) and the axis difference is nothing
      // (4 vs 2, p = 0.68). Russia loses its capital somewhat more often and
      // the Allies win exactly as much, mostly because Japan now keeps a
      // screen at home and actually runs the sealift its transports exist for
      // — which is the whole point of the guard. Reverting it to chase an
      // unestablished metric would reintroduce the bug in report
      // v6eu4xwnyw68q47g (both Japanese transports sunk by one fighter).
      //
      // DEAD END, do not retry: the 16-game tournament cannot answer this at
      // all. Moscow falls 0/1/1/2 across the same four arms at n=16 (p = 0.48
      // at best), and @8's famous "16/16" is luck — its true rate is ~3%. Nor
      // can you trace it per-seed: a seed fixes the opening position only, and
      // rollDice advances one shared cursor, so one different decision
      // reshuffles every later roll. Same seed, different game.
      for (const u of ships) if (!sendable.includes(u)) grounded.add(u.id);
      if (sendable.length === 0) continue;
      // reconstruct a legal path back toward the target
      const path = d === 1
        ? [z, zone]
        : [z, def(z).connections.find((m) => stage.get(m) === 1 && !isEnemyOccupied(state, m, p))!, zone];
      if (d === 2 && !path[1]) continue;
      from.push({ path, ships: sendable });
      reinforcements += sendable.reduce((s, u) => s + Math.max(atkVal(u), 0.5), 0);
    }
    const air = airSupport(state, p, zone, grounded);
    const airStrength = air.reduce((s, a) => s + atkVal(a.unit), 0);
    if (from.length === 0 && air.length === 0) continue; // nothing left to send
    if ((committed + reinforcements + airStrength) / defense >= prof.margin) {
      // What clearing this zone actually destroys: every enemy unit standing in
      // it, cargo included, because land units aboard a transport go down with
      // it (spec §5.2). That is why a loaded transport is a fatter prize than
      // an empty one, and why one lone empty transport is a thin excuse to
      // commit a strike at all.
      const prize = ts.units
        .filter((u) => isEnemy(u.owner, p))
        .reduce((sum, u) => sum + UNITS[u.type].cost, 0);
      // FINISH WHAT YOU STARTED. navalAttack returns one move per call, so a
      // strike is assembled over several calls; if the ranking could change
      // between them the AI would send its first ship to one ocean and the rest
      // to another. Anything we already have committed in the zone outranks
      // every untouched target, which also keeps a fleet already locked in
      // contact fighting where it stands.
      const score = (committed > 0 ? 1e6 : 0) + prize;
      candidates.push({ zone, ts, from, air, shipsHere, score });
    }
  }
  // Best prize first; Array.sort is stable, so equal scores keep the old data
  // order and the change stays confined to zones that genuinely differ in value.
  candidates.sort((a, b) => b.score - a.score);
  for (const c of candidates) {
    const next = c.from[0];
    if (next) {
      return { kind: 'move', unitIds: next.ships.map((u) => u.id), path: next.path };
    }
    // Ships lead, air follows once they are in. But with NO ships to send at
    // all, land-based air alone is a perfectly good strike: a sea zone is
    // cleared, not captured, so nothing of ours has to survive on the water.
    // Without this a power whose navy was sunk could never break a blockade
    // of its own port — live report: a single German battleship sat in the
    // North Sea while the UK, its only harbour shut, stockpiled five idle
    // aircraft in London (and, being "bottled up", spent every IPC buying
    // MORE air it would never fly).
    const committedHere = c.shipsHere === 0 || c.ts.units.some((u) => u.owner === p && u.fought);
    if (committedHere && c.air.length > 0) {
      const a = c.air[0];
      const range = airRange(state, a.unit) - a.unit.movesUsed;
      const path = airPath(state, a.at, c.zone, range, false);
      if (path) return { kind: 'move', unitIds: [a.unit.id], path };
    }
  }
  return null;
}

// --- combat phase ---
function combatPhase(state: GameState, p: Power): Action {
  // Offload EVERY ready transport before resolving any battle, so all waves
  // land into one combined assault instead of attacking piecemeal. Resolving a
  // battle the instant the first transport unloads made each boat's 1-2 units
  // fight the defending stack alone and die — 21 transports threw themselves at
  // Tokyo one at a time and the stack only grew. (The engine rejects offload
  // into an enemy-occupied sea zone, so a zone needing a naval battle still
  // falls through to startBattle and clears first.)
  const legal = legalActions(state, p);
  const offload = legal.find((a) => a.kind === 'offload');
  if (offload) return offload;
  const pending = pendingBattleSpaces(state);
  if (pending.length > 0) return { kind: 'startBattle', territory: pending[0] };
  const rocket = rocketStrike(state, p);
  if (rocket) return rocket;
  return { kind: 'endPhase' };
}

/** How many of our own fighters we would strand by taking `carrier` as a loss.
 * A carrier is not just a 1-attack ship, it is the only runway in the ocean:
 * fighters over deck capacity are destroyed (spec §4.3 / rulebook p. 14) — the
 * defending side's the instant the battle ends, the attacker's at the end of
 * noncombat. Live report: Japan hit the Hawaii sea zone with four fighters,
 * gave up the carrier because it rolled the weakest die, and three fighters
 * went down with it. */
function fightersStranded(state: GameState, zone: string, carrier: Unit, defending: boolean): number {
  const ts = terr(state, zone);
  const side = SIDE_OF[carrier.owner];
  // capacity is a per-SIDE pool in the engine (turn.ts `fighterOverflow`), so
  // an ally's deck counts and the enemy's carriers in the same zone do not
  const fighters = ts.units.filter((u) => u.type === 'fighter' && SIDE_OF[u.owner] === side);
  const seatsAfter =
    (ts.units.filter((u) => u.type === 'carrier' && SIDE_OF[u.owner] === side).length - 1) * 2;
  const homeless = fighters.length - seatsAfter;
  if (homeless <= 0) return 0;
  if (defending) return homeless; // defenders never get a move to fly away
  // The attacker still has its noncombat move: only count the fighters with no
  // reachable airfield or other deck once this carrier is gone. Pull the ship
  // out of the zone for the check so `hasLandingSpot` cannot answer "you can
  // land on the very carrier you are about to sink" — restored immediately.
  const i = ts.units.indexOf(carrier);
  ts.units.splice(i, 1);
  try {
    let stuck = 0;
    for (const u of fighters) {
      if (!hasLandingSpot(state, u, zone, airRange(state, u) - u.movesUsed)) stuck++;
    }
    return Math.min(homeless, stuck);
  } finally {
    ts.units.splice(i, 0, carrier);
  }
}

/** Pick this round's casualties: lose the pieces pulling the LEAST weight in the
 * fight, not simply the cheapest ones. Cheapest-first threw away the wrong unit
 * whenever price and combat value disagree — a bomber costs 15 but defends at 1,
 * a fighter costs 12 and defends at 4, so the cheap-first rule burned the fighter
 * and kept a piece that barely rolls (live report, Kwangtung). Order:
 *   1. weakest in its CURRENT role (defence value when the hits land on the
 *      defending side, attack value when they land on the attackers), plus what
 *      the loss drags down with it — a carrier that leaves fighters homeless
 *      costs its deck's worth of planes, not its own single die,
 *   2. then the ships carrying nothing — a loaded transport drags its cargo
 *      down with it (engine `killUnit`), so an empty one is the better loss,
 *   3. then cheapest, so the surviving force keeps the most board value. */
function casualtyChoice(state: GameState, legal: Action[]): Action {
  const b = state.battle!;
  const ph = b.pendingHits[0];
  const units = ph.eligible
    .map((id) => terr(state, b.territory).units.find((u) => u.id === id))
    .filter((u): u is Unit => !!u);
  if (units.length < ph.hits) return legal[0]; // engine will re-prune; take its list
  const water = def(b.territory).water;
  const power = (u: Unit) => {
    const base = ph.side === 'defender'
      ? (u.type === 'fighter' && state.techs[u.owner].includes('jetPower') ? 5 : defVal(u))
      : atkVal(u);
    // one stranded fighter is worth a bit more than a fighter's own die (12 IPC
    // and a 3/4 roll), so a carrier holding even one plane up outranks losing
    // the plane directly and the ordering stops sinking its own runway
    if (!water || u.type !== 'carrier') return base;
    return base + 4 * fightersStranded(state, b.territory, u, ph.side === 'defender');
  };
  // score once per unit, not once per comparison — the carrier check walks the map
  const score = new Map(units.map((u) => [u.id, power(u)]));
  const ordered = [...units].sort((x, y) =>
    score.get(x.id)! - score.get(y.id)! ||
    x.cargo.length - y.cargo.length ||
    UNITS[x.type].cost - UNITS[y.type].cost);
  return { kind: 'chooseCasualties', unitIds: ordered.slice(0, ph.hits).map((u) => u.id) };
}

function battleDecision(state: GameState, p: Power): Action | null {
  const legal = legalActions(state, p);
  if (legal.length === 0) return null; // not our decision
  const b = state.battle!;
  if (b.pendingHits.length > 0) return casualtyChoice(state, legal);
  if (b.stage === 'subWithdrawAttacker' || b.stage === 'subWithdrawDefender') {
    // A submarine can never fire at aircraft (spec §6.3 / rulebook p. 17). Once the
    // other side is nothing but planes, staying in the battle is a free kill for
    // them: the sub soaks hits round after round and can never shoot back, so it
    // dies eventually with certainty (3e p. 5 says as much — "a surviving defending
    // sub should withdraw"). Slip away instead of grinding. (Live report: a Russian
    // sub sat in the North Sea trading nothing with a lone German fighter.)
    const side = b.stage === 'subWithdrawAttacker' ? 'attacker' : 'defender';
    const foes = battleOpponents(state, side);
    if (foes.length > 0 && foes.every((u) => UNITS[u.type].domain === 'air')) {
      const exits = legal.filter(
        (a): a is Extract<Action, { kind: 'withdrawSubs' }> => a.kind === 'withdrawSubs',
      );
      // prefer slipping away to a zone that already holds friendly ships
      const covered = exits.find((a) => terr(state, a.to).units
        .some((u) => !isEnemy(u.owner, p) && UNITS[u.type].domain === 'sea'));
      const away = covered ?? exits[0];
      if (away) return away;
    }
    return legal.find((a) => a.kind === 'pass') ?? legal[0];
  }
  // retreat decision: press while we out-punch the defense
  const ts = terr(state, b.territory);
  const myAttack = ts.units
    .filter((u) => u.owner === b.attacker && isCombat(u))
    .reduce((s, u) => s + Math.max(atkVal(u), 0.5), 0);
  const theirDefense = defenseOf(state, b.territory, b.attacker);
  if (myAttack >= theirDefense * 0.9) {
    return legal.find((a) => a.kind === 'continueBattle') ?? legal[0];
  }
  return legal.find((a) => a.kind === 'retreat') ?? legal[0];
}

// --- noncombat ---
/** The smallest garrison that makes an income square worth attacking rather than
 *  worth walking into. Two, not "enough to beat what is coming": see
 *  `holdTheIncome`. */
const GARRISON_FLOOR = 2;

/** Top an income territory of ours up to a token garrison, BEFORE the army marches
 *  past it toward the front.
 *
 *  The gap this closes is the one the harness autopsy keeps naming: the Allies
 *  retake lost income 536 times per 16 strong-axis games and hold none of it, and
 *  an Axis economic victory is assembled out of those re-grabs. The march in step
 *  (4) already refuses to walk the LAST defender out of income (the 2026-07-26
 *  scoreboard row), but one infantry defends on 2 — it makes a grab cheap, not
 *  costly. Nothing moved a SECOND unit in. Russia never even reached the march:
 *  it is `defendFirst` and `capitalThreatened` holds from about round 2, so step
 *  (3) rallied toward Moscow and then returned null for the rest of the phase.
 *
 *  MEASURED DEAD END, do not redo (2026-11-28): sizing the reinforcement against
 *  `enemyPressureOn` instead of a flat floor — "send enough to cover the
 *  shortfall" — is strictly worse than doing nothing. Pressure counts every enemy
 *  within two land steps plus all air in range, which on a real front no garrison
 *  can answer, so "enough" degenerates into "everything" and Russia drains its
 *  interior into front squares it loses regardless. 16 games, same seeds: econ
 *  wins 4 -> 5, peak Axis income 71.8 -> 74.4 (max 86 -> 91), recaptures 536 ->
 *  545 i.e. the churn it was built to stop did not move at all. A trace showed it
 *  firing 199 times per 3 games, so it was doing plenty — just the pile failure
 *  redistributed across six approaches.
 *
 *  So: a FLOOR, bounded by construction. At most `GARRISON_FLOOR` land units per
 *  income square, which cannot drain an army however long the front is, aimed at
 *  the free walkover rather than at the fight. Additive by design — three earlier
 *  attempts at this complaint all REFUSED something (don't buy an indefensible
 *  complex, don't site one forward, don't release the capital pile) and every one
 *  cost decisiveness monotonically while leaving the income just as naked. */
function holdTheIncome(state: GameState, p: Power): Action | null {
  const thin: { t: string; short: number; ipc: number }[] = [];
  for (const [t, ts] of Object.entries(state.territories)) {
    if (def(t).water || ts.owner !== p || def(t).ipc <= 0) continue;
    // Only squares an enemy could actually reach — otherwise this would post
    // sentries in Brazil. The test is deliberately the cheap boolean form of
    // pressure, not its magnitude: magnitude is what the dead end above used.
    if (enemyPressureOn(state, t, p) <= 0) continue;
    const held = ts.units.filter((u) =>
      u.owner === p && isCombat(u) && UNITS[u.type].domain === 'land').length;
    if (held >= GARRISON_FLOOR) continue;
    thin.push({ t, short: GARRISON_FLOOR - held, ipc: def(t).ipc });
  }
  if (thin.length === 0) return null;
  // Emptiest first, then richest: a square with nothing on it is a free grab,
  // which is the specific thing being bought off here.
  thin.sort((a, b) => b.short - a.short || b.ipc - a.ipc);

  for (const n of thin) {
    for (const from of def(n.t).connections) {
      if (def(from).water) continue;
      const fts = state.territories[from];
      if (!fts?.owner || isEnemy(fts.owner, p)) continue;
      // Never dismantle a front line to garrison the square behind it: a unit
      // with an enemy next door is already holding ground, and pulling it back
      // out of contact is how the old capital rally swept the map into one pile.
      const atFront = def(from).connections.some((m) =>
        !def(m).water && terr(state, m).units.some((u) => isEnemy(u.owner, p) && isCombat(u)));
      if (atFront) continue;
      const movers = from === CAPITAL_OF[p]
        ? sparesIn(state, p, from)
        : fts.units.filter((u) => u.owner === p && !u.movedPhase && !u.fought &&
            (u.type === 'infantry' || u.type === 'armor'));
      if (movers.length === 0) continue;
      // The same last-defender rule the march uses, for the same reason: filling
      // one hole by opening another is not progress. A donor that is itself
      // income keeps its own floor first — otherwise two thin squares would hand
      // the same infantry back and forth.
      const keep = def(from).ipc > 0 && from !== CAPITAL_OF[p] ? GARRISON_FLOOR : 0;
      const held = fts.units.filter((u) =>
        u.owner === p && isCombat(u) && UNITS[u.type].domain === 'land').length;
      const spare = Math.min(movers.length, Math.max(0, held - keep));
      if (spare === 0) continue;
      // Send the shortfall and not one unit more. Weakest defenders first: an
      // infantry is the cheapest thing that makes an attacker commit, and the
      // armour is worth more at the front.
      const picked = [...movers].sort((a, b) => defVal(a) - defVal(b))
        .slice(0, Math.min(spare, n.short));
      if (picked.length === 0) continue;
      return { kind: 'move', unitIds: picked.map((u) => u.id), path: [from, n.t] };
    }
  }
  return null;
}

function noncombat(state: GameState, p: Power): Action | null {
  // 0) transports that idled through combat: load up / reposition for next turn
  const tp = transportPlay(state, p, 'noncombat');
  if (tp) return tp;
  // 1) land aircraft that flew this turn, or that are parked somewhere unsafe
  for (const [t, ts] of Object.entries(state.territories)) {
    for (const u of ts.units) {
      if (u.owner !== p || UNITS[u.type].domain !== 'air') continue;
      // Staying put is only LEGAL where the square was friendly at turn start
      // and the plane did not fight (spec §4.3 — a just-captured territory is
      // not a landing spot).
      const mayStay = !def(t).water && state.turnStartFriendly.includes(t) &&
        isFriendlySpace(state, t, p) && !u.fought;
      // ...but legal is not the same as wise. A plane standing on a square an
      // enemy can reach, with no infantry of ours in front of it, is a cheap
      // and very profitable target. That is the report: Germany's planes sat in
      // West Europe long after the garrison marched off. Only such planes get
      // reconsidered — everything else keeps the old fast path, or every
      // aircraft would drift to the safest rear square each turn and the
      // forward airbases would empty out.
      if (mayStay && !airParkExposed(state, t, p)) continue;
      const budget = airRange(state, u) - u.movesUsed;
      if (budget <= 0) continue;
      // Land somewhere SAFE, not merely the first friendly square found: a fighter
      // (cost 12) parked in an exposed forward territory is destroyed by a cheap
      // 2-inf + air counterattack (live report named fighters left alone in
      // Ukraine/Caucasus). Rank reachable friendly landings — avoid squares with
      // enemy ground next door, prefer deeper rear and an existing garrison — but
      // always land somewhere (stranded air is lost, spec §4.3).
      const safetyOf = (c: string): number => {
        const adjacentEnemy = def(c).connections.some((m) =>
          !def(m).water && terr(state, m).units.some((x) =>
            isEnemy(x.owner, p) && isCombat(x) && UNITS[x.type].domain === 'land'));
        // Enemy shipping next door can put troops ashore without ever standing
        // on an adjacent LAND square, so the land-only test above is blind to
        // the most common way a coastal airfield is taken. Live report
        // sflg7syibomzgz5l: "AI bad play Germany... Western Europe with 2Ftr,
        // 1Bmb but no Infantry, so easy to capture for UK and high cost and
        // lost value for Germany" — West Europe borders the UK's seas, so by
        // the old test it looked perfectly safe.
        const amphibThreat = def(c).connections.some((m) =>
          def(m).water && terr(state, m).units.some((x) =>
            isEnemy(x.owner, p) && UNITS[x.type].domain === 'sea'));
        const garrison = terr(state, c).units.some((x) =>
          x.owner === p && isCombat(x) && UNITS[x.type].domain === 'land');
        let safety = distanceToEnemy(state, c, p);
        if (adjacentEnemy) safety -= 50;
        if (amphibThreat) safety -= 25;
        // Aircraft are the most expensive thing we own and the worst at holding
        // ground: a bomber defends at 1. Infantry in front of them is what makes
        // an attacker pay. Parking 39 IPC of planes on a reachable square with
        // no ground screen is the specific mistake the report names.
        if (garrison) safety += 3;
        else if (adjacentEnemy || amphibThreat) safety -= 40;
        return safety;
      };
      // Compare against staying put, so a plane only moves when somewhere is
      // genuinely better — otherwise a plane with nowhere good to go would be
      // re-picked every call and the phase would never end.
      const hereSafety = mayStay ? safetyOf(t) : Number.NEGATIVE_INFINITY;
      const candidates = state.turnStartFriendly
        .filter((c) => c !== t && !def(c).water && isFriendlySpace(state, c, p));
      let bestLand: { path: string[]; safety: number } | null = null;
      for (const c of candidates) {
        const path = airPath(state, t, c, budget, true);
        if (!path) continue;
        const safety = safetyOf(c);
        if (!bestLand || safety > bestLand.safety) bestLand = { path, safety };
      }
      if (bestLand && bestLand.safety > hereSafety) {
        return { kind: 'move', unitIds: [u.id], path: bestLand.path };
      }
    }
  }
  // 1b) carrier rescue: sail an idle carrier to a sea zone where own fighters
  // are stranded beyond capacity (the engine's no-kamikaze check now requires
  // a real meeting point — this is the AI keeping that promise)
  for (const [z, ts] of Object.entries(state.territories)) {
    if (!def(z).water) continue;
    const fighters = ts.units.filter((u) => u.owner === p && u.type === 'fighter').length;
    if (fighters === 0) continue;
    const capacity = ts.units.filter((u) => !isEnemy(u.owner, p) && u.type === 'carrier').length * 2;
    if (fighters <= capacity) continue;
    // find an idle own carrier within 2 clear sea moves
    for (const [cz, cts] of Object.entries(state.territories)) {
      if (!def(cz).water) continue;
      const carrier = cts.units.find((u) =>
        u.owner === p && u.type === 'carrier' && !u.movedPhase && !u.fought);
      if (!carrier) continue;
      if (cz === z) continue;
      const direct = def(cz).connections.includes(z);
      const mid = direct ? null : def(cz).connections.find((m) =>
        def(m).water && def(m).connections.includes(z) && !isEnemyOccupied(state, m, p));
      if (!direct && !mid) continue;
      if (isEnemyOccupied(state, z, p)) continue;
      return { kind: 'move', unitIds: [carrier.id], path: direct ? [cz, z] : [cz, mid!, z] };
    }
  }
  // 1c) escort duty: an idle warship in a zone with no friendly transports sails
  // to the nearest zone holding UNESCORTED own transports — a screen only works
  // if it sits WITH the boats (live reports: single transports left as free kills
  // for enemy air; "Japan needs a fleet"). One warship per call; stateless.
  const berth = newBoatPort(state, p);
  for (const [wz, wts] of Object.entries(state.territories)) {
    if (!def(wz).water) continue;
    const warship = wts.units.find((u) =>
      u.owner === p && UNITS[u.type].domain === 'sea' && u.type !== 'transport' &&
      !u.movedPhase && !u.fought);
    if (!warship) continue;
    // "Already escorting" used to mean only "a transport is in my zone" —
    // presence, not need. Live report k41l5xlvnhn93xpj: Japan's entire navy was
    // a battleship and a submarine sitting with ONE transport in the Japan Sea
    // Zone, while THREE loaded transports — 41 IPC counting their cargo, with
    // seven Allied aircraft in range — sat alone in the Solomons. Two hulls over
    // one boat is a surplus. Release the surplus; never the last escort.
    const hereTrn = wts.units.filter((u) => u.owner === p && u.type === 'transport').length;
    const hereWar = wts.units.filter((u) =>
      u.owner === p && UNITS[u.type].domain === 'sea' && u.type !== 'transport').length;
    if (hereTrn > 0 && hereWar - 1 < hereTrn) continue; // leaving would strip these boats
    // A warship held back for transports being built this turn is escorting
    // too, even though the zone looks empty — it is waiting for them. Without
    // this the reserve kept in combat movement would promptly sail off to cover
    // some other lone boat and the new ones would still be born bare.
    if (wz === berth) continue;
    const parents = seaParents(state, wz, p);
    // Nearest-first sent the screen to whichever bare zone was closest, which is
    // how a lone empty hull outranked three loaded transports. Go by what is
    // actually at stake per hop travelled: cargo counts, because the infantry
    // riding a transport drowns with it.
    let best: { path: string[]; worth: number } | null = null;
    for (const [tz, tts] of Object.entries(state.territories)) {
      if (!def(tz).water || tz === wz) continue;
      const trns = tts.units.filter((u) => u.owner === p && u.type === 'transport');
      if (trns.length === 0) continue;
      const escorted = tts.units.some((u) =>
        u.owner === p && UNITS[u.type].domain === 'sea' && u.type !== 'transport');
      if (escorted) continue;
      const path = seaPathTo(parents, wz, tz);
      if (!path || path.length < 2) continue;
      let value = 0;
      for (const t of trns) {
        value += UNITS.transport.cost;
        for (const cid of t.cargo) {
          const c = tts.units.find((u) => u.id === cid);
          if (c) value += UNITS[c.type].cost;
        }
      }
      const worth = value / Math.max(1, path.length - 1);   // IPC covered per hop
      if (!best || worth > best.worth) best = { path, worth };
    }
    if (best) {
      return { kind: 'move', unitIds: [warship.id], path: best.path.slice(0, Math.min(3, best.path.length)) };
    }
  }
  // 2) hold the income: top up our own income squares that an enemy could walk
  // into, before anything marches past them. Runs ahead of the capital rally on
  // purpose — a `defendFirst` power under threat returns null at the end of (3),
  // so for Russia this was the only phase in which the approaches could ever be
  // reinforced at all, and it was unreachable.
  const garrison = holdTheIncome(state, p);
  if (garrison) return garrison;
  // 3) defensive powers under threat rally everything toward the capital
  const prof = PROFILES[p];
  if (prof.defendFirst && capitalThreatened(state, p)) {
    const cap = CAPITAL_OF[p];
    for (const [t, ts] of Object.entries(state.territories)) {
      if (def(t).water || t === cap) continue;
      const movers = ts.units.filter((u) =>
        u.owner === p && !u.movedPhase && !u.fought &&
        (u.type === 'infantry' || u.type === 'armor'));
      if (movers.length === 0) continue;
      // Same last-defender guard as the march in (4) below, and for the same
      // reason — the rally was the bigger leak. `capitalThreatened` is a bare
      // yes/no (any enemy ground within two land steps), which for Russia holds
      // from round 2 to the end of the game, so this branch fired every single
      // turn and swept the map clean into one pile. Live report pr1cd7zmh3wymr58:
      // 24 infantry in Moscow while Japan took Evenki and Novosibirsk with one
      // infantry apiece and held Soviet Far East with none — Axis economic
      // victory on round 4. Free walkovers like that are what such a win is
      // assembled from, so reinforcing the capital must not strip the income
      // bare on the way. One infantry does not stop an assault; it turns a free
      // grab into a fight the attacker has to be willing to take.
      //
      // strong-axis harness (the only matchup that reproduces this — see the
      // scoreboard in scripts/strong-axis.ts): econ wins 5/16 -> 2/16, peak axis
      // income 72.6 -> 65.8. Moscow fell LESS, 12/16 -> 3/16, because the forward
      // defenders slow the advance instead of all queueing up behind it.
      //
      // DEAD END, do not redo (2026-10-15): gating this rally on a sufficiency
      // test instead — rally only while the capital's defence is under 1.5x the
      // attack power within two steps — looked like the obvious fix and was
      // measurably worse. Releasing the pile does not garrison anything: the
      // freed units march to the front under (4) and die there, so undefended
      // income barely moved while Moscow started falling. Hold the income on the
      // way past; do not just open the gate.
      let marching = movers;
      if (def(t).ipc > 0) {
        const defenders = ts.units.filter((u) =>
          u.owner === p && isCombat(u) && UNITS[u.type].domain === 'land');
        if (defenders.length - movers.length < 1) marching = movers.slice(0, movers.length - 1);
      }
      if (marching.length === 0) continue;
      const step = stepToward(state, t, cap, p);
      if (step) return { kind: 'move', unitIds: marching.map((u) => u.id), path: [t, step] };
    }
    return null; // hold everything else
  }
  // 4) march one idle, safe-area ground unit toward the front — concentrated on
  // a single breakthrough objective (the nearest enemy capital) rather than each
  // unit drifting to its own nearest enemy, which smears the army along the whole
  // front and never masss a stack big enough to break a defended line. Or toward
  // the embarkation coast when the war effort needs sealift (live report:
  // Russia's army has to walk to Karelia to board for London).
  const seaOnlyCapital = sealiftCapital(state, p);
  const objective = breakthroughCapital(state, p);
  for (const [t, ts] of Object.entries(state.territories)) {
    if (def(t).water) continue;
    const hasAdjacentEnemy = def(t).connections.some((n) =>
      !def(n).water && terr(state, n).units.some((u) => isEnemy(u.owner, p) && isCombat(u)));
    if (hasAdjacentEnemy) continue; // already at the front — hold
    const movers = t === CAPITAL_OF[p]
      ? sparesIn(state, p, t)
      : terr(state, t).units.filter((u) =>
          u.owner === p && !u.movedPhase && !u.fought &&
          (u.type === 'infantry' || u.type === 'armor'));
    if (movers.length === 0) continue;
    // Never march the LAST defender out of an income territory. The guard above
    // only holds units that already have an enemy UNIT next door, so the army
    // walks away from territory the enemy merely borders — and an empty income
    // territory is a free walkover. That is what an Axis economic victory is
    // built out of: in the harness autopsy the Axis held 16 IPC with no garrison
    // anywhere on it, and the two analysed real games were the same picture at
    // 16-20 IPC. One infantry does not stop an assault, but it turns a free grab
    // into a fight the attacker has to be willing to take.
    let marching = movers;
    if (def(t).ipc > 0 && t !== CAPITAL_OF[p]) {
      const defenders = ts.units.filter((u) =>
        u.owner === p && isCombat(u) && UNITS[u.type].domain === 'land');
      if (defenders.length - movers.length < 1) marching = movers.slice(0, movers.length - 1);
    }
    if (marching.length === 0) continue;
    let step: string | null = null;
    if (seaOnlyCapital && myTransportCount(state, p) > 0) {
      const embark = embarkCoast(state, p, t);
      if (embark && embark !== t) step = stepToward(state, t, embark, p);
    }
    // funnel toward the breakthrough capital; fall back to nearest-enemy when it
    // is unreachable by land (greedy gradient finds no closer friendly neighbour)
    step = step ?? (objective ? stepTowardGoal(state, t, objective, p) : null) ?? stepTowardEnemy(state, t, p);
    if (step) return { kind: 'move', unitIds: marching.map((u) => u.id), path: [t, step] };
  }
  return null;
}

/** First step of the shortest friendly-land path from `from` to `goal`. */
function stepToward(state: GameState, from: string, goal: string, p: Power): string | null {
  const parent = new Map<string, string>([[from, '']]);
  let frontier = [from];
  for (let d = 0; d < 10 && frontier.length; d++) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const n of def(cur).connections) {
        if (def(n).water || parent.has(n)) continue;
        if (!isFriendlySpace(state, n, p)) continue;
        parent.set(n, cur);
        if (n === goal) {
          let node = n;
          while (parent.get(node) !== from) node = parent.get(node)!;
          return node;
        }
        next.push(n);
      }
    }
    frontier = next;
  }
  return null;
}

/** First step of the shortest friendly-land path toward any enemy-held territory. */
function stepTowardEnemy(state: GameState, from: string, p: Power): string | null {
  const parent = new Map<string, string>([[from, '']]);
  let frontier = [from];
  for (let d = 0; d < 12 && frontier.length; d++) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const n of def(cur).connections) {
        if (def(n).water || parent.has(n)) continue;
        const nts = terr(state, n);
        const enemyish = (nts.owner !== null && isEnemy(nts.owner, p)) ||
          nts.units.some((u) => isEnemy(u.owner, p) && isCombat(u));
        parent.set(n, cur);
        if (enemyish) {
          // walk back to the first step
          let node = n;
          while (parent.get(node) !== from) node = parent.get(node)!;
          // the step itself must be friendly to move there in noncombat
          return isFriendlySpace(state, node, p) ? node : null;
        }
        if (isFriendlySpace(state, n, p) && !state.neutrals.includes(n)) next.push(n);
      }
    }
    frontier = next;
  }
  return null;
}

// --- mobilize ---
/** Every sea zone a power could place a freshly bought ship into: the water
 *  neighbours of the complexes it held at turn start. Mirrors mobilizeActions()
 *  in legal.ts — the whole point is that the two agree. */
function shipPorts(state: GameState, p: Power): string[] {
  const out: string[] = [];
  for (const t of state.turnStartFactories) {
    const ts = terr(state, t);
    if (ts.owner !== p || !ts.units.some((u) => u.type === 'factory' && u.owner === p)) continue;
    for (const z of def(t).connections) {
      if (def(z).water && !isEnemyOccupied(state, z, p) && !out.includes(z)) out.push(z);
    }
  }
  return out;
}

/** How good a sea zone is as the birthplace of a ship. Shared by mobilize()
 *  (which chooses) and newBoatPort() (which has to predict that choice a phase
 *  earlier, while there is still a warship left to reserve). */
function shipPortScore(state: GameState, zone: string, p: Power, type: UnitType): number {
  let score = -distanceToEnemy(state, zone, p);
  const openWater = def(zone).connections.some((n) => def(n).water);
  if (!openWater) score -= 100; // a lake: last resort only
  if (type === 'transport') {
    const escorted = terr(state, zone).units.some((u) =>
      u.owner === p && u.type !== 'transport' && UNITS[u.type].domain === 'sea');
    // Don't drop an UNESCORTED transport next to enemy air / warships that will
    // sink it for free next turn (live report: UK/Russia parked transports in
    // the East Mediterranean where Axis fighters picked them off every round).
    const threatened = def(zone).connections.some((n) =>
      terr(state, n).units.some((u) => isEnemy(u.owner, p) && isCombat(u) &&
        (UNITS[u.type].domain === 'air' || UNITS[u.type].domain === 'sea')));
    if (threatened && !escorted) score -= 60;
    // DELIBERATELY NOT WIDENED (2026-10-18): penalising an unescorted port even
    // when no enemy is next door looked like the tidy fix for the new-build half
    // of report v6eu4xwnyw68q47g, and it is the wrong lever. Japan — the power in
    // the report — has exactly ONE port, so no amount of site scoring can place
    // its boats anywhere safer; and any penalty big enough to steer a two-port
    // complex is big enough to send USA's west-coast yard back to the Gulf of
    // Mexico, which is precisely the measured gain of standard@7. The reserve in
    // navalAttack is what actually protects new boats; this stays a tie-break.
  }
  return score;
}

/** The zone a transport bought this turn will most likely be born in, or null
 *  if none are on order. Known during combat movement — `state.purchases` is
 *  filled in the purchase phase, which comes first — which is the last moment a
 *  warship can still be held back to meet the boats. */
function newBoatPort(state: GameState, p: Power): string | null {
  if (!state.purchases.some((i) => i.type === 'transport')) return null;
  let best: { z: string; score: number } | null = null;
  for (const z of shipPorts(state, p)) {
    const score = shipPortScore(state, z, p, 'transport');
    if (!best || score > best.score) best = { z, score };
  }
  return best?.z ?? null;
}

function mobilize(state: GameState, p: Power): Action {
  const legal = legalActions(state, p);
  let places = legal.filter((a): a is Extract<Action, { kind: 'place' }> => a.kind === 'place');
  if (places.length === 0) return { kind: 'endPhase' };
  // Constrained-first: place SEA units before land units. Ships need a coastal
  // factory with an open zone (often exactly one); land can use any factory. If
  // cheap infantry eats a limited port-factory's capacity first, the ships are
  // forfeited (live report: Germany lost 2 bought transports — 16 IPC — because
  // 2 infantry filled Karelia, its only open port, before the boats placed).
  const seaPlaces = places.filter((a) => !!a.seaZone);
  if (seaPlaces.length > 0) places = seaPlaces;
  // score placements: units near the enemy; factories ALSO by income (a 1-IPC
  // complex builds 1 unit/turn — live probe put one in Evenki); ships never
  // into landlocked seas (live probe launched a transport onto the Caspian)
  const capPile = terr(state, CAPITAL_OF[p]).units
    .filter((u) => u.owner === p && UNITS[u.type].domain === 'land' && u.type !== 'factory').length;
  let best: { a: Action; score: number } | null = null;
  for (const a of places) {
    // Measure from where the unit actually APPEARS. For a ship that is the sea
    // zone, not the complex: both ports of a two-port complex are the same
    // distance from the complex, so this used to tie and fall through to
    // iteration order — which is alphabetical, so USA's west-coast yard always
    // chose the Gulf of Mexico over the Pacific it was building against.
    let score = a.seaZone
      ? shipPortScore(state, a.seaZone, p, a.type)
      : -distanceToEnemy(state, a.territory, p);
    if (a.type === 'factory') {
      score += def(a.territory).ipc * 3;
      // ...and away from ground the enemy can overrun next turn. Without this the
      // "near the enemy" term above put the complex on the most exposed square on
      // the board and gift-wrapped it (see factoryExposure).
      score -= Math.min(60, factoryExposure(state, a.territory, p) * 4);
      // Prefer a site whose output can WALK to a front. Otherwise equal-looking
      // sites are decided by iteration order and the complex can land on an island
      // whose every unit then needs a boat (the reported alternative to Egypt was
      // South Africa, which marches north through Africa).
      if (distanceToEnemyByLand(state, a.territory, p) < 99) score += 2;
    }
    // don't keep stuffing an overflowing capital (log: 161 units in Moscow)
    if (a.territory === CAPITAL_OF[p] && !a.seaZone && capPile > 35) score -= 50;
    if (!best || score > best.score) best = { a, score };
  }
  return best!.a;
}

function distanceToEnemy(state: GameState, from: string, p: Power): number {
  const seen = new Set([from]);
  let frontier = [from];
  for (let d = 1; d <= 15; d++) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const n of def(cur).connections) {
        if (seen.has(n)) continue;
        seen.add(n);
        const nts = terr(state, n);
        if (!def(n).water && nts.owner !== null && isEnemy(nts.owner, p)) return d;
        next.push(n);
      }
    }
    frontier = next;
  }
  return 99;
}

/** Like distanceToEnemy but marching only — never crossing water. */
function distanceToEnemyByLand(state: GameState, from: string, p: Power): number {
  const seen = new Set([from]);
  let frontier = [from];
  for (let d = 1; d <= 15; d++) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const n of def(cur).connections) {
        if (seen.has(n) || def(n).water) continue;
        seen.add(n);
        const nts = terr(state, n);
        if (nts.owner !== null && isEnemy(nts.owner, p)) return d;
        next.push(n);
      }
    }
    frontier = next;
  }
  return 99;
}

// --- transports & amphibious play ---

/** BFS over sea zones the power can sail through (no enemy-occupied zones,
 * closed canals respected). Returns parent links for path reconstruction. */
function seaParents(state: GameState, from: string, p: Power): Map<string, string> {
  const parent = new Map<string, string>([[from, '']]);
  let frontier = [from];
  while (frontier.length) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const n of def(cur).connections) {
        if (!def(n).water || parent.has(n)) continue;
        if (isEnemyOccupied(state, n, p)) continue;
        if (!canalOpen(state, cur, n, p)) continue;
        parent.set(n, cur);
        next.push(n);
      }
    }
    frontier = next;
  }
  return parent;
}

function seaPathTo(parents: Map<string, string>, from: string, to: string): string[] | null {
  if (!parents.has(to)) return null;
  const path = [to];
  let cur = to;
  while (cur !== from) {
    cur = parents.get(cur)!;
    path.unshift(cur);
  }
  return path;
}

/** Enemy coastal territories to invade, best first. Scoring favors strategic
 * value over raw weakness (log lesson: 'weakest anywhere' scattered the Allies
 * into worthless Africa grabs while a 3-defender Moscow sat un-liberated):
 * liberating an allied capital or hitting an enemy capital dominates, then
 * income, against the cost of cracking the garrison. */
function invasionTargets(state: GameState, p: Power): { land: string; zone: string; defense: number }[] {
  const capitals = new Set(TURN_ORDER.map((q) => CAPITAL_OF[q]));
  const out: { land: string; zone: string; defense: number; score: number }[] = [];
  for (const [t, ts] of Object.entries(state.territories)) {
    if (def(t).water || state.neutrals.includes(t)) continue;
    const enemyHeld = ts.owner !== null && isEnemy(ts.owner, p);
    if (!enemyHeld) continue;
    const defense = defenseOf(state, t, p);
    const capitalBonus = capitals.has(t) ? 25 : 0;
    const score = capitalBonus + def(t).ipc * 2 - defense * 1.5 + canalBonus(state, t, p);
    for (const z of def(t).connections) {
      if (def(z).water) out.push({ land: t, zone: z, defense, score });
    }
  }
  return out.sort((a, b) => b.score - a.score);
}

/** Strategic value of capturing land `t`: a canal gate is worth a lot when
 * taking it would let your alliance use a canal it can't currently use (player
 * insight: Japan should take Panama to bring its Pacific fleet to the Atlantic,
 * not grab Cuba for income). 0 for ordinary territory. */
function canalBonus(state: GameState, t: string, p: Power): number {
  let bonus = 0;
  for (const c of CANALS) {
    if (!c.requires.includes(t)) continue;
    // would we then control every gate of this canal?
    const others = c.requires.filter((g) => g !== t);
    const othersOurs = others.every((g) => {
      const o = terr(state, g).owner;
      return o !== null && !isEnemy(o, p);
    });
    if (othersOurs) bonus += 20; // capturing t opens the canal for our fleet
  }
  return bonus;
}

/** One transport decision per call: unload (assault/walkover) > sail > load. */
function transportPlay(state: GameState, p: Power, phase: 'combatMove' | 'noncombat'): Action | null {
  for (const [zone, ts] of Object.entries(state.territories)) {
    if (!def(zone).water) continue;
    for (const tr of ts.units) {
      if (tr.owner !== p || tr.type !== 'transport') continue;

      // 1) loaded & adjacent to a worthwhile enemy coast → assault (combat move only).
      // Strength counts EVERY loaded friendly transport in this zone — they all
      // unload into the same battle this turn (single-boat math meant a 5-boat
      // flotilla never dared attack a 2-defender beach).
      if (tr.cargo.length > 0 && phase === 'combatMove' && !isEnemyOccupied(state, zone, p)) {
        const flotillaCargoIds = ts.units
          .filter((u) => u.owner === p && u.type === 'transport' && u.cargo.length > 0)
          .flatMap((u) => u.cargo);
        const cargoUnits = ts.units.filter((u) => flotillaCargoIds.includes(u.id));
        const cargoAtk = cargoUnits.reduce((s, u) => s + Math.max(atkVal(u), 0.5), 0);
        // among coasts we can actually take, land on the most VALUABLE one —
        // not just the first in adjacency order (canal gates + income, player
        // insight: take Panama over Cuba to open the canal)
        let bestBeach: { t: string; score: number } | null = null;
        for (const t of def(zone).connections) {
          if (def(t).water || state.neutrals.includes(t)) continue;
          const lts = terr(state, t);
          if (!(lts.owner !== null && isEnemy(lts.owner, p))) continue;
          const defense = defenseOf(state, t, p);
          const committed = lts.units
            .filter((u) => u.owner === p && isCombat(u))
            .reduce((s, u) => s + Math.max(atkVal(u), 0.5), 0);
          const airStrength = defense > 0
            ? airSupport(state, p, t).reduce((s, a) => s + atkVal(a.unit), 0)
            : 0;
          // Endgame grind: when the enemy side is economically crippled (its
          // combined production can no longer replace losses faster than the
          // Allies inflict them), throw the waves in even on poor single-wave
          // odds. Each amphibious wave is a losing trade per-unit, but the
          // Allies rebuild ~34/turn while a stripped Japan rebuilds ~4 — so the
          // attrition still ends with the capital falling. Without this the
          // margin check parks a fully-loaded invasion fleet next to Tokyo
          // forever (observed: 17 loaded transports idle → draw). Gated tightly
          // on enemyIncome so it never loosens commitment in a live economy.
          // Throw the waves when the enemy is economically crippled OR when our
          // side simply dominates the board — a faster win is a stronger player,
          // and a 2:1 side should be storming the last capital, not parking a
          // loaded fleet beside it while Japan keeps a moderate income (the
          // stalemate: forward factories + 15 transports, yet Tokyo never
          // assaulted because income was just over the crippled line).
          const dominant = SIDE_OF[p] === 'allies' &&
            sideStrength(state, 'allies') >= 2 * sideStrength(state, 'axis');
          const crippled = SIDE_OF[p] === 'allies' && (enemyIncome(state, p) <= 12 || dominant);
          const power = cargoAtk + committed + airStrength;
          // Crippled endgame: throw ANY real wave at the capital regardless of
          // odds. Allies can't combine fleets — each power assaults alone on its
          // own turn, and no single national fleet out-punches a stacked Tokyo —
          // so the only way through is fight-to-death attrition: every wave kills
          // a few defenders the stripped enemy can't replace. The >=6 floor keeps
          // us from trickling a lone boat into the meat grinder.
          // THE PARKED FLEET IS A LANDING PROBLEM, NOT A LOADING ONE (measured
          // 2026-07-26, scripts/probe-econ-denial.ts reports the sealift chain).
          // In a harness autopsy of an Axis economic win the Allies had 11 loaded
          // transports and ALL ELEVEN were already sitting beside an Axis coast,
          // refusing to disembark because 1.4:1 never came. The fleet does the
          // hard part and then stops.
          //
          // DEAD END, do not redo as-is: relaxing this commit to 0.9:1 for a wave
          // with weight (power >= 4), gated on axis production >= 70, was a
          // complete no-op — harness 2/16 econ wins and peak income 69.3
          // unchanged, benchmark 4.2/8.5 unchanged, and a 24-game tournament came
          // back byte-identical. The gate is why: all-heuristic axis income peaks
          // at ~66 on average, so it almost never fires, and the games where it
          // does fire are decided by round 6-15 — too early for sealift to matter
          // at all. Lowering the gate would make it fire in ordinary positions,
          // which is the broad-relaxation class that has regressed this AI
          // repeatedly. If this is picked up again, the lever to try is getting
          // the army moving EARLIER, not landing it on worse odds later.
          const commit = defense === 0 || (crippled && power >= 6) || power / defense >= PROFILES[p].margin;
          if (commit) {
            const score = def(t).ipc * 2 + canalBonus(state, t, p) - defense;
            if (!bestBeach || score > bestBeach.score) bestBeach = { t, score };
          }
        }
        if (bestBeach) return { kind: 'offload', transportId: tr.id, to: bestBeach.t };
      }

      // 2) loaded but not in position → sail toward the weakest reachable beach
      if (tr.cargo.length > 0 && !tr.movedPhase) {
        const parents = seaParents(state, zone, p);
        for (const target of invasionTargets(state, p)) {
          const path = seaPathTo(parents, zone, target.zone);
          if (!path || path.length < 2) continue;
          const hop = path.slice(0, Math.min(3, path.length)); // up to 2 zones
          return { kind: 'move', unitIds: [tr.id], path: hop };
        }
      }

      // 3) empty & unmoved → load 2 infantry (or 1 armor) from an adjacent coast
      // (capital garrison floor respected via sparesIn — the rest is sealift)
      if (tr.cargo.length === 0 && !tr.movedPhase) {
        for (const t of def(zone).connections) {
          if (def(t).water) continue;
          const lts = terr(state, t);
          if (lts.owner !== p) continue;
          const spares = sparesIn(state, p, t);
          const inf = spares.filter((u) => u.type === 'infantry');
          const armor = spares.filter((u) => u.type === 'armor');
          // In the crippled-enemy grind, load armor (attack 3) over 2 infantry
          // (attack 2): a fight-to-the-death amphibious assault is won by total
          // attack power, so harder-hitting cargo drains the defending stack.
          const grind = SIDE_OF[p] === 'allies' && enemyIncome(state, p) <= 12;
          if (grind && armor.length >= 1 && spares.length >= 2) {
            return { kind: 'load', unitIds: [armor[0].id], transportId: tr.id };
          }
          if (inf.length >= 2) {
            return { kind: 'load', unitIds: [inf[0].id, inf[1].id], transportId: tr.id };
          }
          if (armor.length >= 1 && spares.length >= 2) {
            return { kind: 'load', unitIds: [armor[0].id], transportId: tr.id };
          }
        }
        // 3b) nothing to pick up here → sail home: head for the nearest zone
        // beside an owned coast with surplus troops (live report: the whole US
        // fleet sat beached and empty in Congo/Wake while Washington held 38)
        const parents = seaParents(state, zone, p);
        let bestPath: string[] | null = null;
        for (const [t, lts] of Object.entries(state.territories)) {
          if (def(t).water || lts.owner !== p) continue;
          if (sparesIn(state, p, t).filter((u) => u.type === 'infantry').length < 2) continue;
          for (const z of def(t).connections) {
            if (!def(z).water || z === zone) continue;
            const path = seaPathTo(parents, zone, z);
            if (path && path.length >= 2 && (!bestPath || path.length < bestPath.length)) bestPath = path;
          }
        }
        if (bestPath) {
          return { kind: 'move', unitIds: [tr.id], path: bestPath.slice(0, Math.min(3, bestPath.length)) };
        }
      }
    }
  }
  return null;
}
