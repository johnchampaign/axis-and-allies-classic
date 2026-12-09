// Why does the heuristic AI's AXIS income FALL from round 2? (dead-end note in
// src/ai/heuristic.ts, 2026-12-08). Peak Axis income is the opening setup plus a
// bump, so three mid-game target-valuation changes were all inert. This probe
// separates the two possible causes, which call for opposite fixes:
//   (a) the Axis never TAKES income territory  -> an offence/opening problem;
//   (b) the Axis takes it and LOSES it, or loses its own starting squares
//       -> a holding problem (garrisons, overextension, counterattack).
// CHANGES NO BEHAVIOUR. Per round it ledgers every income-territory flip with
// the round and both owners, plus each Axis power's unit count and banked IPCs,
// so "bought nothing" and "bought and lost it" are distinguishable.
//
// Run: node node_modules/vite-node/vite-node.mjs scripts/probe-axis-expansion.ts [games]
import { Rng } from 'digital-boardgame-framework';
import { chooseAction } from '../src/ai/heuristic';
import { axisAndAlliesAdapter as adapter } from '../src/engine/adapter';
import { def } from '../src/engine/data';
import { productionLevel } from '../src/engine/helpers';
import { createGame } from '../src/engine/setup';
import { SIDE_OF, TURN_ORDER, type GameState, type Power, type Side } from '../src/engine/types';

const N = Number(process.argv[2] ?? 8);
const MAX_ROUNDS = 40;
const MAX_ACTIONS = 100_000;
const AXIS: Power[] = TURN_ORDER.filter((p) => SIDE_OF[p] === 'axis');

const sideIncome = (s: GameState, side: Side) =>
  TURN_ORDER.filter((p) => SIDE_OF[p] === side).reduce((n, p) => n + productionLevel(s, p), 0);
const unitsOf = (s: GameState, side: Side) => {
  let land = 0, sea = 0, air = 0;
  for (const ts of Object.values(s.territories)) for (const u of ts.units) {
    if (u.owner === null || SIDE_OF[u.owner] !== side) continue;
    if (u.type === 'infantry' || u.type === 'armor') land++;
    else if (u.type === 'fighter' || u.type === 'bomber') air++;
    else if (u.type !== 'factory' && u.type !== 'aaGun') sea++;
  }
  return { land, sea, air };
};

const landGar = (s2: GameState, t: string, side: Side) =>
  s2.territories[t].units.filter((u) => SIDE_OF[u.owner] === side &&
    (u.type === 'infantry' || u.type === 'armor')).length;

/** One ownership change of an income-bearing land territory. */
interface Flip { round: number; t: string; ipc: number; from: string; to: string;
                 /** owner's land garrison at the last sample before the flip */
                 garrison: number;
                 /** attacker land units adjacent at that same sample */
                 threat: number }

/** What an Axis power left standing on one of its own income squares at the END
 *  of its own turn — the decision we can actually influence — and whether that
 *  square was still Axis-held when its turn came round again. */
interface Left { power: Power; round: number; t: string; ipc: number;
                 garrison: number; adjEnemy: number; lost: boolean }

interface Report {
  seed: number; winner: string; rounds: number;
  rows: { round: number; axis: number; allies: number;
          axisLand: number; alliesLand: number; banked: number;
          per: Record<Power, number> }[];
  flips: Flip[];
  left: Left[];
}

function playGame(seed: number): Report {
  let state = createGame(seed);
  const pick = Rng.fromState((seed ^ 0x5f5f) >>> 0);
  let actions = 0, lastRound = -1, lastTurn = state.globalTurn;
  const rows: Report['rows'] = [];
  const flips: Flip[] = [];
  const left: Left[] = [];
  // Open audits: income squares an Axis power left behind, awaiting the verdict
  // when its own next turn starts.
  let pending: Left[] = [];
  const owner = new Map<string, string>();
  // garrison/threat as of the previous sample, so a flip can be attributed to
  // "walked into an empty square" vs "overran a real defence".
  const garrison = new Map<string, number>();
  const threat = new Map<string, number>();
  const adjThreat = (s2: GameState, t: string, side: Side) =>
    def(t).connections.reduce((n, c) => n + (def(c).water ? 0 : landGar(s2, c, side)), 0);
  for (const [t, ts] of Object.entries(state.territories)) {
    if (!def(t).water && def(t).ipc > 0 && ts.owner) {
      owner.set(t, ts.owner);
      garrison.set(t, landGar(state, t, SIDE_OF[ts.owner]));
      threat.set(t, adjThreat(state, t, SIDE_OF[ts.owner] === 'axis' ? 'allies' : 'axis'));
    }
  }

  const sample = () => {
    const au = unitsOf(state, 'axis'), lu = unitsOf(state, 'allies');
    rows.push({
      round: state.round,
      axis: sideIncome(state, 'axis'), allies: sideIncome(state, 'allies'),
      axisLand: au.land, alliesLand: lu.land,
      banked: AXIS.reduce((n, p) => n + (state.ipcs[p] ?? 0), 0),
      per: Object.fromEntries(TURN_ORDER.map((p) => [p, productionLevel(state, p)])) as Record<Power, number>,
    });
    for (const [t, ts] of Object.entries(state.territories)) {
      if (def(t).water || def(t).ipc === 0 || !ts.owner) continue;
      const was = owner.get(t);
      if (was && was !== ts.owner) {
        flips.push({ round: state.round, t, ipc: def(t).ipc, from: was, to: ts.owner,
          garrison: garrison.get(t) ?? 0, threat: threat.get(t) ?? 0 });
      }
      owner.set(t, ts.owner);
      garrison.set(t, landGar(state, t, SIDE_OF[ts.owner]));
      threat.set(t, adjThreat(state, t, SIDE_OF[ts.owner] === 'axis' ? 'allies' : 'axis'));
    }
  };
  sample();

  while (adapter.currentActor(state) !== null && state.round < MAX_ROUNDS && actions < MAX_ACTIONS) {
    const actor = adapter.currentActor(state)!;
    const a = chooseAction(state, actor);
    let applied = false;
    if (a) {
      const r = adapter.tryApplyAction!(state, a, actor);
      if (r.ok) { state = r.state; applied = true; }
    }
    if (!applied) {
      const legal = adapter.legalActions(state, actor);
      if (legal.length === 0) throw new Error(`stall at ${state.phase}/${actor}`);
      const r = adapter.tryApplyAction!(state, legal[pick.int(legal.length)], actor);
      if (!r.ok) throw new Error(`legal action rejected: ${r.reason}`);
      state = r.state;
    }
    if (state.round !== lastRound) { sample(); lastRound = state.round; }
    // A power-turn just ended: close out the audits of whoever is about to play
    // (their squares survived a full lap), and open fresh ones for the Axis power
    // that has just finished.
    if (state.globalTurn !== lastTurn) {
      lastTurn = state.globalTurn;
      const now = state.current;
      for (const a of pending) {
        if (a.power !== now) continue;
        a.lost = state.territories[a.t].owner === null || SIDE_OF[state.territories[a.t].owner!] !== 'axis';
        left.push(a);
      }
      pending = pending.filter((a) => a.power !== now);
      const justPlayed = TURN_ORDER[(TURN_ORDER.indexOf(now) + TURN_ORDER.length - 1) % TURN_ORDER.length];
      if (SIDE_OF[justPlayed] === 'axis') {
        for (const [t, ts] of Object.entries(state.territories)) {
          if (def(t).water || ts.owner !== justPlayed || def(t).ipc <= 0) continue;
          const adjEnemy = def(t).connections.reduce((n, c) =>
            n + (def(c).water ? 0 : landGar(state, c, 'allies')), 0);
          if (adjEnemy === 0) continue; // only squares an enemy can walk into
          pending.push({ power: justPlayed, round: state.round, t, ipc: def(t).ipc,
            garrison: landGar(state, t, 'axis'), adjEnemy, lost: false });
        }
      }
    }
    actions++;
  }
  sample();
  return { seed, winner: state.winner ?? 'round-cap', rounds: state.round, rows, flips, left };
}

const reports: Report[] = [];
for (let i = 0; i < N; i++) reports.push(playGame(31337 + i));

const medianOf = (xs: number[]) => { if (!xs.length) return 0; const a = [...xs].sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; };
const avg = (xs: number[]) => xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1) : 'n/a';
const sideOf = (p: string) => SIDE_OF[p as Power];

console.log(`axis expansion probe — ${N} games, all-heuristic\n`);

// Per-seed lines, for a PAIRED test between two builds. The headline statistic is
// mean Axis income over rounds 2-8: early enough that nearly every game is still
// alive in both arms (so it is not survivorship), and an average rather than a
// peak, which is what "the income curve stops falling" actually means. Peak
// income is a max-statistic and far too noisy to carry a decision at n=48.
console.log('per-seed (for paired comparison):');
for (const r of reports) {
  const inc = (lo: number, hi: number) => {
    const xs: number[] = [];
    for (let k = lo; k <= hi; k++) {
      const v = r.rows.filter((x) => x.round === k).pop();
      if (v) xs.push(v.axis);
    }
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
  };
  const thin = r.left.filter((a) => a.garrison <= 1);
  console.log(`  seed ${r.seed} inc2-8 ${inc(2, 8).toFixed(2)} inc2-14 ${inc(2, 14).toFixed(2)} ` +
    `thin ${thin.length} thinlost ${thin.filter((a) => a.lost).length} ` +
    `ipclost ${thin.filter((a) => a.lost).reduce((n, a) => n + a.ipc, 0)} ` +
    `${r.winner} r${r.rounds}`);
}


// 1. The ledger: per round, IPC the Axis gained and IPC it lost.
console.log('per-round axis ledger (medians; gains = allied->axis flips, losses = axis->allied):');
console.log('  r   income  land  bank | +ipc  -ipc   net | #gains #losses');
const maxR = Math.min(Math.max(...reports.map((r) => r.rounds)), 14);
for (let round = 0; round <= maxR; round++) {
  const vals = reports.map((r) => r.rows.filter((x) => x.round === round).pop()).filter((v) => v);
  if (!vals.length) continue;
  const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
  const gain = reports.map((r) => r.flips.filter((f) => f.round === round && sideOf(f.to) === 'axis'));
  const loss = reports.map((r) => r.flips.filter((f) => f.round === round && sideOf(f.to) === 'allies'));
  const gIpc = gain.map((fs) => fs.reduce((n, f) => n + f.ipc, 0));
  const lIpc = loss.map((fs) => fs.reduce((n, f) => n + f.ipc, 0));
  console.log(
    `  r${String(round).padEnd(2)} ${String(med(vals.map((v) => v!.axis))).padEnd(7)} ` +
    `${String(med(vals.map((v) => v!.axisLand))).padEnd(5)} ${String(med(vals.map((v) => v!.banked))).padEnd(5)}| ` +
    `${avg(gIpc).padStart(4)}  ${avg(lIpc).padStart(4)}  ${(Number(avg(gIpc)) - Number(avg(lIpc))).toFixed(1).padStart(5)} | ` +
    `${avg(gain.map((f) => f.length)).padStart(6)} ${avg(loss.map((f) => f.length)).padStart(7)}`);
}

// 2. Totals over a whole game: is the Axis gaining at all, and keeping it?
const allFlips = reports.flatMap((r) => r.flips);
const axisGains = allFlips.filter((f) => sideOf(f.to) === 'axis');
const axisLosses = allFlips.filter((f) => sideOf(f.to) === 'allies');
const ownStart = (f: Flip) => sideOf(f.t === 'x' ? f.from : (def(f.t).originalOwner ?? 'russia'));
console.log(`\nwhole-game totals (per game):`);
console.log(`  axis gains : ${avg(reports.map((r) => r.flips.filter((f) => sideOf(f.to) === 'axis').length))} flips, ` +
  `${avg(reports.map((r) => r.flips.filter((f) => sideOf(f.to) === 'axis').reduce((n, f) => n + f.ipc, 0)))} ipc`);
console.log(`  axis losses: ${avg(reports.map((r) => r.flips.filter((f) => sideOf(f.to) === 'allies').length))} flips, ` +
  `${avg(reports.map((r) => r.flips.filter((f) => sideOf(f.to) === 'allies').reduce((n, f) => n + f.ipc, 0)))} ipc`);
const axisHomeLost = axisLosses.filter((f) => ownStart(f) === 'axis');
console.log(`  of those losses, originally AXIS territory: ${axisHomeLost.length}/${axisLosses.length} flips ` +
  `(${avg(reports.map((r) => r.flips.filter((f) => sideOf(f.to) === 'allies' && ownStart(f) === 'axis').reduce((n, f) => n + f.ipc, 0)))} ipc/game)`);

// 3. Churn: squares the Axis takes and then gives straight back.
const churn = new Map<string, { taken: number; lost: number; ipc: number }>();
for (const f of allFlips) {
  const e = churn.get(f.t) ?? { taken: 0, lost: 0, ipc: f.ipc };
  if (sideOf(f.to) === 'axis') e.taken++; else e.lost++;
  churn.set(f.t, e);
}
const top = [...churn.entries()].sort((a, b) => (b[1].taken + b[1].lost) - (a[1].taken + a[1].lost)).slice(0, 16);
console.log(`\nmost-contested income squares (over ${N} games):`);
for (const [t, e] of top) {
  console.log(`  ${t.padEnd(22)} ipc ${String(e.ipc).padEnd(3)} axis took ${String(e.taken).padEnd(4)} axis lost ${String(e.lost).padEnd(4)} ` +
    `${def(t).originalOwner ? `(starts ${def(t).originalOwner})` : ''}`);
}

// 3b. How defended was an Axis square at the last look before it fell? A floor of
// GARRISON_FLOOR=2 is meant to make a grab cost something; if these are mostly 0-1
// the floor is not reaching them, and if they are 2 the floor is simply too low.
const fellFromAxis = allFlips.filter((f) => sideOf(f.from) === 'axis');
const hist = new Map<number, number>();
for (const f of fellFromAxis) hist.set(Math.min(f.garrison, 5), (hist.get(Math.min(f.garrison, 5)) ?? 0) + 1);
console.log(`\naxis income squares at the last sample before they fell (${fellFromAxis.length} flips):`);
for (let g = 0; g <= 5; g++) {
  const n = hist.get(g) ?? 0;
  if (!n) continue;
  const ipc = fellFromAxis.filter((f) => Math.min(f.garrison, 5) === g).reduce((a, f) => a + f.ipc, 0);
  console.log(`  garrison ${g === 5 ? '5+' : String(g)}: ${String(n).padStart(4)} flips (${(100 * n / fellFromAxis.length).toFixed(0)}%), ${ipc} ipc, ` +
    `median allied land adjacent ${medianOf(fellFromAxis.filter((f) => Math.min(f.garrison, 5) === g).map((f) => f.threat))}`);
}
const undef = fellFromAxis.filter((f) => f.garrison === 0);
console.log(`  undefended when lost: ${(100 * undef.length / fellFromAxis.length).toFixed(0)}% of flips, ` +
  `${avg(reports.map((r) => r.flips.filter((f) => sideOf(f.from) === 'axis' && f.garrison === 0).reduce((a, f) => a + f.ipc, 0)))} ipc/game`);

// 3c. The decision we control: what did the Axis LEAVE on a reachable income
// square at the end of its own turn, and did that square survive one lap?
const allLeft = reports.flatMap((r) => r.left);
console.log(`\nwhat the Axis left on reachable income squares, end of its own turn ` +
  `(${allLeft.length} square-turns over ${N} games):`);
console.log('  garrison  square-turns   lost before our next turn   ipc lost');
for (let g = 0; g <= 4; g++) {
  const set = allLeft.filter((a) => (g === 4 ? a.garrison >= 4 : a.garrison === g));
  if (!set.length) continue;
  const lost = set.filter((a) => a.lost);
  console.log(`  ${(g === 4 ? '4+' : String(g)).padEnd(9)} ${String(set.length).padStart(8)}  ` +
    `${String(lost.length).padStart(14)} (${(100 * lost.length / set.length).toFixed(0)}%)  ` +
    `${String(lost.reduce((n, a) => n + a.ipc, 0)).padStart(11)}`);
}
const thinLeft = allLeft.filter((a) => a.garrison <= 1);
console.log(`  left at <=1 defender with an enemy next door: ${thinLeft.length} square-turns ` +
  `(${(100 * thinLeft.length / Math.max(1, allLeft.length)).toFixed(0)}%), ` +
  `${avg(reports.map((r) => r.left.filter((a) => a.garrison <= 1 && a.lost).reduce((n, a) => n + a.ipc, 0)))} ipc/game lost from them`);
const byPower = new Map<string, { n: number; thin: number; lost: number }>();
for (const a of allLeft) {
  const e = byPower.get(a.power) ?? { n: 0, thin: 0, lost: 0 };
  e.n++; if (a.garrison <= 1) e.thin++; if (a.lost) e.lost++;
  byPower.set(a.power, e);
}
for (const [p, e] of byPower) {
  console.log(`    ${p.padEnd(8)} ${e.n} square-turns, ${e.thin} left thin (${(100 * e.thin / e.n).toFixed(0)}%), ` +
    `${e.lost} lost (${(100 * e.lost / e.n).toFixed(0)}%)`);
}
const thinTop = new Map<string, number>();
for (const a of thinLeft) thinTop.set(a.t, (thinTop.get(a.t) ?? 0) + 1);
console.log(`  squares most often left thin: ` +
  [...thinTop.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([t, n]) => `${t} ${n}x`).join(', '));

// 4. Per-power income at the start versus the end: which power is bleeding.
console.log(`\nper-power income, round 1 vs final (median):`);
const medOf = (xs: number[]) => { const a = [...xs].sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; };
for (const p of TURN_ORDER) {
  const first = reports.map((r) => (r.rows.find((x) => x.round === 1) ?? r.rows[0]).per[p]);
  const last = reports.map((r) => r.rows[r.rows.length - 1].per[p]);
  const d = medOf(last) - medOf(first);
  console.log(`  ${p.padEnd(8)} ${SIDE_OF[p].padEnd(7)} r1 ${String(medOf(first)).padEnd(4)} -> final ${String(medOf(last)).padEnd(4)} ` +
    `(${d >= 0 ? '+' : ''}${d})`);
}

console.log(`\noutcomes: ${reports.filter((r) => r.winner === 'allies').length} allies, ` +
  `${reports.filter((r) => r.winner === 'axis').length} axis, ` +
  `${reports.filter((r) => r.winner === 'round-cap').length} round-cap; ` +
  `median length r${[...reports.map((r) => r.rounds)].sort((a, b) => a - b)[Math.floor(N / 2)]}`);
