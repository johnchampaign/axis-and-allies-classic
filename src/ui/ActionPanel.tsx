// Phase-aware action composer. Playbook "Option A": functional over pretty —
// the engine (tryApplyAction server-side) is the legality authority; the UI
// optimistically offers actions and surfaces the server's rejection reasons.
import { useEffect, useMemo, useRef, useState } from 'react';
import territoriesJson from '../../data/territories.json';
import unitsJson from '../../data/units.json';
import { newComplexSlotsLeft } from '../engine/helpers';
import { SIDE_OF, TECH_BY_ROLL, type Action, type GameState, type Power, type Tech, type Unit, type UnitType } from '../engine/types';
import { POWER_COLOR, POWER_NAME, UNIT_NAME } from './theme';

// Player-facing names + effect descriptions for the six weapon-development techs.
// Effects mirror the engine (combat.ts / turn.ts / helpers.ts).
const TECH_INFO: Record<Tech, { label: string; desc: string }> = {
  jetPower: { label: 'Jet Power', desc: 'Your fighters defend on a 5 or less (instead of 4).' },
  rockets: { label: 'Rockets', desc: 'Once per turn one of your AA guns fires a rocket at an enemy industrial complex up to 3 spaces away, destroying 1–6 of that power’s IPCs.' },
  superSubs: { label: 'Super Submarines', desc: 'Your submarines hit on a 3 or less when attacking (instead of 2).' },
  longRangeAircraft: { label: 'Long-Range Aircraft', desc: 'Your fighters move 6 and bombers move 8 (instead of 4 and 6).' },
  industrialTechnology: { label: 'Industrial Technology', desc: 'Every unit you build costs 1 IPC less.' },
  heavyBombers: { label: 'Heavy Bombers', desc: 'Your bombers ATTACK with 3 dice instead of 1 — in battle and in strategic bombing raids. They still defend with one die.' },
};

/** The Heavy Bombers house rule changes what the technology DOES, so the tooltip
 *  has to follow the game it is being read in rather than the rulebook. */
function techDesc(t: Tech, view: GameState): string {
  if (t === 'heavyBombers' && view.heavyBombersBestOfTwo) {
    return 'House rule in this game: your bombers ATTACK with 2 dice and keep the best one, so they hit far more often but never score more than one hit. In a strategic bombing raid they roll 2 dice and take the higher for damage. They still defend with one die.';
  }
  return TECH_INFO[t].desc;
}

const TERR: Record<string, { id: string; name: string; water: boolean; ipc: number; connections: string[] }> =
  Object.fromEntries(
    (territoriesJson.territories as { id: string; name: string; water: boolean; ipc: number; connections: string[] }[])
      .map((t) => [t.id, t]),
  );
const UNITS = unitsJson.units as Record<UnitType, { cost: number; move: number; domain: string }>;
const BUYABLE: UnitType[] = ['infantry', 'armor', 'fighter', 'bomber', 'transport', 'submarine', 'carrier', 'battleship', 'aaGun', 'factory'];

export function tname(tid: string): string { return TERR[tid]?.name ?? tid; }

/** Shortest path over the board graph, restricted to the moving unit's domain
 * (land units never route through sea zones, ships never through land; air
 * flies over anything) and avoiding blocked intermediates (e.g. enemy-occupied
 * sea zones — ships cannot pass through them; the destination itself may be
 * blocked, that's an attack). Client-side mirror of the engine BFS — the
 * server re-validates, so an imperfect path just gets a clear rejection. */
export function shortestPath(
  from: string, to: string, avoidNeutrals: string[],
  domain: 'land' | 'sea' | 'air' = 'air',
  blocked: Set<string> = new Set(),
): string[] | null {
  if (from === to) return [from];
  const ok = (t: string) =>
    domain === 'air' ? true : domain === 'land' ? !TERR[t].water : TERR[t].water;
  const parent = new Map<string, string>([[from, '']]);
  const queue = [from];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const n of TERR[cur]?.connections ?? []) {
      // neutrals may be entered (3-IPC violation) but never passed through;
      // blocked spaces likewise are valid destinations but not waypoints
      if (parent.has(n) || ((avoidNeutrals.includes(n) || blocked.has(n)) && n !== to)) continue;
      if (n !== to && !ok(n)) continue;
      if (n === to && !ok(n)) continue;
      parent.set(n, cur);
      if (n === to) {
        const path = [to];
        let p = cur;
        while (p !== '') { path.unshift(p); p = parent.get(p)!; }
        return path;
      }
      queue.push(n);
    }
  }
  return null;
}

const box: React.CSSProperties = {
  background: '#26323f', borderRadius: 8, padding: 12, marginBottom: 10,
};
const btn: React.CSSProperties = {
  background: '#3d5166', color: '#e8e4d8', border: '1px solid #557', borderRadius: 6,
  padding: '6px 10px', margin: 3, cursor: 'pointer',
};
const primary: React.CSSProperties = { ...btn, background: '#5f7e4d', borderColor: '#7a9' };

/** Client-side mirror of the engine's end-of-noncombat crash rules (spec §4.3):
 * planes that would be lost if the phase ended right now. */
function doomedAircraft(view: GameState, you: Power): { tid: string; type: string; count: number }[] {
  const out: { tid: string; type: string; count: number }[] = [];
  const enemySide = (o: Power) => POWER_SIDE[o] !== POWER_SIDE[you];
  for (const [tid, ts] of Object.entries(view.territories)) {
    const water = TERR[tid].water;
    const mine = ts.units.filter((u) => u.owner === you && (u.type === 'fighter' || u.type === 'bomber'));
    if (mine.length === 0) continue;
    if (!water) {
      const friendly = ts.owner !== null && !enemySide(ts.owner) &&
        ts.units.every((u) => !enemySide(u.owner));
      for (const u of mine) {
        const safe = friendly && (!u.fought || view.turnStartFriendly.includes(tid));
        if (!safe) push(tid, u.type);
      }
    } else {
      // own-side carrier capacity vs own-side fighters; bombers never stay at sea
      const sideFighters = ts.units.filter((u) => u.type === 'fighter' && !enemySide(u.owner)).length;
      const capacity = ts.units.filter((u) => u.type === 'carrier' && !enemySide(u.owner)).length * 2;
      let overflow = Math.max(0, sideFighters - capacity);
      for (const u of mine) {
        if (u.type === 'bomber') push(tid, 'bomber');
        else if (overflow > 0) { push(tid, 'fighter'); overflow--; }
      }
    }
  }
  function push(tid: string, type: string) {
    const e = out.find((x) => x.tid === tid && x.type === type);
    if (e) e.count++;
    else out.push({ tid, type, count: 1 });
  }
  return out;
}
/** Troops still aboard a transport that sits next to a territory this power is
 * already attacking. Live report u11cw8bhbnits6fz: "I launch an amphibious
 * assault and forget to unload the transports and my air support is already in
 * the fight ... are you sure you want to leave all these troops offshore?"
 * Deliberately narrow so an ordinary ferry run is never nagged: the boat must be
 * able to unload right now (no enemy ships in its zone — those are fought first
 * and the landing follows, spec §5.4) and the coast must be an enemy one where
 * this power's own units have already been committed. */
function troopsLeftOffshore(view: GameState, you: Power): { zone: string; to: string; count: number }[] {
  const out: { zone: string; to: string; count: number }[] = [];
  const enemy = (o: Power) => POWER_SIDE[o] !== POWER_SIDE[you];
  for (const [zone, ts] of Object.entries(view.territories)) {
    if (!TERR[zone]?.water) continue;
    if (ts.units.some((u) => enemy(u.owner))) continue;
    const count = ts.units
      .filter((u) => u.owner === you && u.type === 'transport' && !u.unloaded)
      .reduce((s, u) => s + u.cargo.length, 0);
    if (count === 0) continue;
    for (const to of TERR[zone].connections) {
      if (TERR[to].water) continue;
      const land = view.territories[to];
      if (!land || !land.units.some((u) => u.owner === you)) continue;
      const hostile = (land.owner !== null && enemy(land.owner)) ||
        land.units.some((u) => enemy(u.owner) && u.type !== 'factory' && u.type !== 'aaGun');
      if (hostile) { out.push({ zone, to, count }); break; }
    }
  }
  return out;
}
const POWER_SIDE: Record<Power, 'axis' | 'allies'> = {
  russia: 'allies', germany: 'axis', uk: 'allies', japan: 'axis', usa: 'allies',
};

export function ActionPanel({
  view, you, yourTurn, legal, submit, selected, selectedUnits, clearSelection, canUndo, onUndo, listUndo,
}: {
  view: GameState;
  you: Power;
  yourTurn: boolean;
  legal: Action[];
  submit: (a: Action) => Promise<void>;
  selected: string | null;
  selectedUnits: number[];
  clearSelection: () => void;
  canUndo: boolean;
  onUndo: (steps?: number) => Promise<void>;
  listUndo: () => Promise<string[]>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The "undo several" list (null = closed). It describes one exact position,
  // so any change to the position closes it rather than leave stale rows.
  const [undoList, setUndoList] = useState<string[] | null>(null);
  useEffect(() => { setUndoList(null); }, [view.seq, view.phase, view.current]);
  const [confirmCrash, setConfirmCrash] = useState<{ tid: string; type: string; count: number }[] | null>(null);
  const [confirmUnplaced, setConfirmUnplaced] = useState<{ type: string; count: number }[] | null>(null);
  const [confirmOffshore, setConfirmOffshore] = useState<{ zone: string; to: string; count: number }[] | null>(null);
  const [confirmSurrender, setConfirmSurrender] = useState(false);

  // A batch (e.g. "all 19" placements) goes to the server one action at a time,
  // so the board fills in gradually; without a counter it looked like the button
  // had placed a single unit and stopped (live report, 2026-11-09).
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const act = async (a: Action | Action[]) => {
    setError(null);
    setBusy(true);
    const list = Array.isArray(a) ? a : [a];
    try {
      for (let i = 0; i < list.length; i++) {
        if (list.length > 1) setProgress({ done: i, total: list.length });
        await submit(list[i]);
      }
      clearSelection();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  if (view.phase === 'gameOver') {
    return <div style={box}><b>Game over.</b> {view.winReason}</div>;
  }

  const battle = view.battle;
  const iDecide = legal.length > 0;
  if (battle) {
    return (
      <BattlePanel view={view} you={you} legal={legal} act={act} error={error} busy={busy} />
    );
  }

  if (!yourTurn || !iDecide) {
    return (
      <div style={box}>
        Waiting for <b>{POWER_NAME[view.current]}</b> ({view.phase}).
      </div>
    );
  }

  return (
    <div>
      {error && <div style={{ ...box, background: '#5d2f2f' }}>⚠ {error}</div>}
      {progress && (
        <div style={{ ...box, background: '#3d4f2f' }}>
          Working… {progress.done} of {progress.total} done — please wait.
        </div>
      )}
      {canUndo && (
        <div style={{ marginBottom: 6 }}>
          <button
            style={btn}
            disabled={busy}
            title="Take back your last action. Available until you roll dice (combat, tech, rockets) or end your turn."
            onClick={async () => { setBusy(true); try { await onUndo(); setUndoList(null); } finally { setBusy(false); } }}
          >
            ↶ Undo last action
          </button>{' '}
          <button
            style={btn}
            disabled={busy}
            title="See your recent actions and go back several at once."
            onClick={async () => {
              if (undoList) { setUndoList(null); return; }
              setBusy(true);
              try { setUndoList(await listUndo()); } catch { setUndoList(null); } finally { setBusy(false); }
            }}
          >
            {undoList ? 'Hide list' : 'Undo several…'}
          </button>
          {undoList && (
            <div style={{ ...box, marginTop: 6 }}>
              <div style={{ fontSize: 12, opacity: 0.8, marginBottom: 4 }}>
                Your actions, newest first. Pick one to take it back along with everything after it.
              </div>
              {undoList.length === 0 && <div style={{ fontSize: 12 }}>Nothing to take back.</div>}
              {undoList.map((label, i) => (
                <button
                  key={i}
                  style={{ ...btn, display: 'block', width: '100%', textAlign: 'left', marginBottom: 3, fontSize: 12 }}
                  disabled={busy}
                  title={`Take back ${i + 1} action${i ? 's' : ''}`}
                  onClick={async () => {
                    setBusy(true);
                    try { await onUndo(i + 1); setUndoList(null); } finally { setBusy(false); }
                  }}
                >
                  ↶ {i + 1}. {label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {view.phase === 'tech' && <TechPanel view={view} you={you} act={act} />}
      {view.phase === 'purchase' && <PurchasePanel view={view} you={you} act={act} />}
      {(view.phase === 'combatMove' || view.phase === 'noncombat') && (
        <MovePanel view={view} you={you} act={act} selected={selected} selectedUnits={selectedUnits} />
      )}
      {view.phase === 'combat' && <CombatPanel view={view} legal={legal} act={act} />}
      {view.phase === 'mobilize' && <MobilizePanel view={view} you={you} act={act} selected={selected} busy={busy} />}
      {confirmCrash ? (
        <div style={{ ...box, border: '2px solid #c0392b' }}>
          <b>⚠ Aircraft will be lost!</b>
          <div style={{ fontSize: 13, margin: '6px 0' }}>
            Ending the phase now destroys these planes (no legal landing):
            <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
              {confirmCrash.map((d, i) => (
                <li key={i}>{d.count}× {UNIT_NAME[d.type]} in {tname(d.tid)}</li>
              ))}
            </ul>
            Planes must end the turn in a territory that was friendly at the start of
            your turn (fighters may also land on a carrier with room).
          </div>
          <button style={primary} disabled={busy} onClick={() => setConfirmCrash(null)}>
            Go back and move them
          </button>
          <button style={btn} disabled={busy}
            onClick={() => { setConfirmCrash(null); act({ kind: 'endPhase' }); }}>
            End phase anyway (lose {confirmCrash.reduce((s, d) => s + d.count, 0)})
          </button>
        </div>
      ) : confirmOffshore ? (
        <div style={{ ...box, border: '2px solid #c0392b' }}>
          <b>⚠ Troops still on their transports!</b>
          <div style={{ fontSize: 13, margin: '6px 0' }}>
            You are attacking next to these boats, but the troops aboard have not
            been landed:
            <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
              {confirmOffshore.map((d, i) => (
                <li key={i}>{d.count} unit{d.count === 1 ? '' : 's'} in {tname(d.zone)}, beside {tname(d.to)}</li>
              ))}
            </ul>
            Once the combat move ends they cannot join the attack. To land them,
            select the sea zone and unload.
          </div>
          <button style={primary} disabled={busy} onClick={() => setConfirmOffshore(null)}>
            Go back and unload
          </button>
          <button style={btn} disabled={busy}
            onClick={() => { setConfirmOffshore(null); act({ kind: 'endPhase' }); }}>
            End phase anyway (leave them aboard)
          </button>
        </div>
      ) : confirmUnplaced ? (
        <div style={{ ...box, border: '2px solid #c0392b' }}>
          <b>⚠ Units will be lost!</b>
          <div style={{ fontSize: 13, margin: '6px 0' }}>
            You have paid for these but not placed them yet, and ending the phase
            forfeits them along with the IPCs they cost:
            <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
              {confirmUnplaced.map((d, i) => (
                <li key={i}>{d.count}× {UNIT_NAME[d.type as UnitType] ?? d.type}</li>
              ))}
            </ul>
            Place them at one of your industrial complexes first. If no complex has
            room left, they cannot be placed at all and will be lost.
          </div>
          <button style={primary} disabled={busy} onClick={() => setConfirmUnplaced(null)}>
            Go back and place them
          </button>
          <button style={btn} disabled={busy}
            onClick={() => { setConfirmUnplaced(null); act({ kind: 'endPhase' }); }}>
            End phase anyway (lose {confirmUnplaced.reduce((s, d) => s + d.count, 0)})
          </button>
        </div>
      ) : (
        <button style={btn} disabled={busy} onClick={() => {
          if (view.phase === 'noncombat') {
            const doomed = doomedAircraft(view, you);
            if (doomed.length > 0) { setConfirmCrash(doomed); return; }
          }
          if (view.phase === 'combatMove') {
            const offshore = troopsLeftOffshore(view, you);
            if (offshore.length > 0) { setConfirmOffshore(offshore); return; }
          }
          // Unplaced purchases are forfeited with their IPCs (spec §1.2, engine
          // turn.ts "unplaced purchases are lost"). Live report 82lt2b2dofn9db37,
          // item 13: "If I click End mobilize phase when I still have units to
          // place, please give me a reminder." An earlier report lost two
          // transports this way without being asked.
          if (view.phase === 'mobilize' && view.purchases.length > 0) {
            const byType = new Map<string, number>();
            for (const q of view.purchases) byType.set(q.type, (byType.get(q.type) ?? 0) + 1);
            setConfirmUnplaced([...byType].map(([type, count]) => ({ type, count })));
            return;
          }
          act({ kind: 'endPhase' });
        }}>
          End {view.phase} phase ▸
        </button>
      )}
      {confirmSurrender ? (
        <div style={{ ...box, border: '2px solid #c0392b' }}>
          <b>Surrender the game?</b>
          <div style={{ fontSize: 13, margin: '6px 0' }}>
            This concedes immediately — the {SIDE_OF[you] === 'axis' ? 'Allies' : 'Axis'} win. It cannot be undone.
          </div>
          <button style={btn} disabled={busy} onClick={() => setConfirmSurrender(false)}>Keep playing</button>
          <button style={{ ...btn, background: '#c0392b', color: '#fff' }} disabled={busy}
            onClick={() => { setConfirmSurrender(false); act({ kind: 'surrender' }); }}>
            Surrender
          </button>
        </div>
      ) : (
        <button style={{ ...btn, opacity: 0.6, fontSize: 12, marginTop: 8 }} disabled={busy}
          onClick={() => setConfirmSurrender(true)}>
          Surrender…
        </button>
      )}
    </div>
  );
}

function TechPanel({ view, you, act }: { view: GameState; you: Power; act: (a: Action | Action[]) => void }) {
  const [dice, setDice] = useState(1);
  const cash = view.ipcs[you];
  const n = Number.isInteger(dice) && dice > 0 ? dice : 1;
  // explain WHY the roll is unavailable — a silently disabled button reads as
  // "nothing happens" (live playtest report)
  const allTechs = view.techs[you].length >= 6;
  const blocked = allTechs
    ? null // handled below — no roll UI at all
    : view.techRolledThisTurn
      ? 'You already made your development attempt this turn — all research dice are bought in one roll (each 6 is a breakthrough).'
      : cash < n * 5
        ? `Not enough IPCs: ${n} ${n === 1 ? 'die costs' : 'dice cost'} ${n * 5}, you have ${cash}.`
        : null;
  return (
    <div style={box}>
      <b>Weapons development</b> — {cash} IPCs.
      <div style={{ margin: '4px 0' }}>
        {TECH_BY_ROLL.map((t) => {
          const owned = view.techs[you].includes(t);
          return (
            <div key={t} title={techDesc(t, view)}
              style={{ fontSize: 13, cursor: 'help', opacity: owned ? 1 : 0.8,
                textDecoration: 'underline dotted', textUnderlineOffset: 3, width: 'fit-content' }}>
              <span style={{ opacity: 0.7 }}>{owned ? '✅' : '•'}</span>{' '}
              <b>{TECH_INFO[t].label}</b>{owned ? ' (developed)' : ''}
            </div>
          );
        })}
      </div>
      {allTechs ? (
        <div style={{ fontSize: 13, marginTop: 4 }}>
          🎓 You have developed every technology — nothing left to research.
        </div>
      ) : (
        <div>
          <input type="number" min={1} max={Math.floor(cash / 5) || 1} value={dice}
            onChange={(e) => setDice(Number(e.target.value))} style={{ width: 50 }} />
          <button style={btn} disabled={!!blocked}
            onClick={() => act({ kind: 'rollTech', dice: n })}>
            Roll {n} {n === 1 ? 'die' : 'dice'} ({n * 5} IPCs)
          </button>
        </div>
      )}
      {blocked && <div style={{ fontSize: 12, opacity: 0.8, marginTop: 4 }}>{blocked}</div>}
      {!allTechs && <div style={{ fontSize: 12, opacity: 0.7 }}>Results appear in the game log below the board.</div>}
    </div>
  );
}

function PurchasePanel({ view, you, act }: { view: GameState; you: Power; act: (a: Action | Action[]) => void }) {
  const [order, setOrder] = useState<Partial<Record<UnitType, number>>>({});
  const discount = view.techs[you].includes('industrialTechnology') ? 1 : 0;
  const cost = (t: UnitType) => UNITS[t].cost - discount;
  const total = (Object.entries(order) as [UnitType, number][]).reduce((s, [t, n]) => s + cost(t) * n, 0);
  const cash = view.ipcs[you];
  // The set's four spare industrial complexes are shared by all five powers, so
  // "how many are left" is a real question a player cannot answer from the board
  // without counting it piece by piece. Live report 43ybach57afjh7ff item 29 asked
  // for exactly this ("I guess you'd need to display how many are still available
  // to buy"). Every other unit type is unlimited, so only this row gets a ceiling.
  const complexesLeft = newComplexSlotsLeft(view);
  const ceiling = (t: UnitType) => (t === 'factory' ? complexesLeft : Infinity);
  return (
    <div style={box}>
      <b>Purchase units</b> — {cash} IPCs, spending {total}.
      <table style={{ width: '100%' }}>
        <tbody>
          {BUYABLE.map((t) => (
            <tr key={t}>
              <td>{UNIT_NAME[t]}{t === 'factory' && ` (${complexesLeft} left in the set)`}</td>
              <td>{cost(t)}</td>
              <td>
                <button style={btn} onClick={() => setOrder((o) => ({ ...o, [t]: Math.max(0, (o[t] ?? 0) - 1) }))}>−</button>
                {order[t] ?? 0}
                <button style={btn} disabled={(order[t] ?? 0) >= ceiling(t)}
                  onClick={() => setOrder((o) => ({ ...o, [t]: Math.min(ceiling(t), (o[t] ?? 0) + 1) }))}>+</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {complexesLeft === 0 && (
        <div style={{ fontSize: 12, opacity: 0.8 }}>
          All four spare industrial complexes are on the board — no more can be built by anyone (FAQ p. 1).
        </div>
      )}
      <button style={primary} disabled={total > cash}
        onClick={() => act({ kind: 'purchase', order })}>
        Buy ({total} IPCs) &amp; continue ▸
      </button>
      <div style={{ fontSize: 12, opacity: 0.7 }}>Buying ends the purchase phase. Use “End purchase phase” to buy nothing.</div>
    </div>
  );
}

function MovePanel({
  view, you, act, selected, selectedUnits,
}: {
  view: GameState; you: Power; act: (a: Action | Action[]) => void;
  selected: string | null; selectedUnits: number[];
}) {
  const [dest, setDest] = useState('');
  const [via, setVia] = useState(''); // optional blitz waypoint for armor
  const [sbr, setSbr] = useState(false);
  const phase = view.phase;
  const units = selected ? view.territories[selected].units.filter((u) => u.owner === you) : [];
  const chosen = units.filter((u) => selectedUnits.includes(u.id));
  // chosen units grouped by movement domain; a mixed land+air selection is
  // legal — the composer submits one engine move per domain (the engine keeps
  // its moves single-domain), and destinations are limited to spaces EVERY
  // group can reach.
  const byDomain = useMemo(() => {
    const m = new Map<'land' | 'sea' | 'air', Unit[]>();
    for (const u of chosen) {
      const d = UNITS[u.type].domain as 'land' | 'sea' | 'air';
      if (!m.has(d)) m.set(d, []);
      m.get(d)!.push(u);
    }
    return m;
  }, [selectedUnits, selected]);

  // spaces holding enemy units: ships can't pass through them, and land/sea
  // paths shouldn't accidentally route into a fight (still fine as the
  // destination — that's an attack)
  const hostileSpaces = useMemo(() => {
    const out = new Set<string>();
    for (const [t, ts] of Object.entries(view.territories)) {
      if (ts.units.some((u) => POWER_SIDE[u.owner] !== POWER_SIDE[you])) out.add(t);
    }
    return out;
  }, [view, you]);

  // An all-armor combat move may blitz THROUGH an enemy territory whose only
  // pieces are an industrial complex and/or AA gun — they are captured in
  // passing, not blockers (engine movement.ts, spec §13.20). Live report: a
  // USSR tank in Ukraine wasn't offered Southern Europe because East Europe
  // held a lone German factory.
  const landBlocked = useMemo(() => {
    const allArmor = phase === 'combatMove' && chosen.length > 0 && chosen.every((u) => u.type === 'armor');
    if (!allArmor) return hostileSpaces;
    const out = new Set<string>();
    for (const t of hostileSpaces) {
      const ts = view.territories[t];
      const onlyStatic = !TERR[t].water && ts.owner !== null && POWER_SIDE[ts.owner] !== POWER_SIDE[you] &&
        ts.units.every((u) => POWER_SIDE[u.owner] === POWER_SIDE[you] || u.type === 'factory' || u.type === 'aaGun');
      if (!onlyStatic) out.add(t);
    }
    return out;
  }, [hostileSpaces, phase, selectedUnits, selected, view, you]);

  const budgetOf = (u: Unit): number => {
    let move = UNITS[u.type].move;
    if (view.techs[you].includes('longRangeAircraft')) {
      if (u.type === 'fighter') move = 6;
      if (u.type === 'bomber') move = 8;
    }
    return Math.max(0, move - u.movesUsed);
  };

  // A plane in the noncombat phase must END on a legal landing spot, not just
  // anywhere in range: a land territory friendly SINCE TURN START (engine
  // movement.ts moveAir), or — fighters only — a friendly carrier with a spare
  // deck slot. Without this the dropdown offered every in-range space, enemy
  // capitals included (live report: a UK bomber was offered Germany to "land").
  const airLandOk = (t: string, airUnits: Unit[]): boolean => {
    const ts = view.territories[t];
    if (!TERR[t].water) {
      const friendly = ts.owner !== null && POWER_SIDE[ts.owner] === POWER_SIDE[you] &&
        ts.units.every((u) => POWER_SIDE[u.owner] === POWER_SIDE[you]);
      return friendly && view.turnStartFriendly.includes(t);
    }
    // sea: only an all-fighter group can land, and only on a friendly carrier
    // with room (2 deck slots per carrier)
    if (!airUnits.every((u) => u.type === 'fighter')) return false;
    if (ts.units.some((u) => POWER_SIDE[u.owner] !== POWER_SIDE[you])) return false;
    const carriers = ts.units.filter((u) => u.type === 'carrier' && POWER_SIDE[u.owner] === POWER_SIDE[you]).length;
    const fighters = ts.units.filter((u) => u.type === 'fighter' && POWER_SIDE[u.owner] === POWER_SIDE[you]).length;
    return carriers * 2 > fighters;
  };

  const destOptions = useMemo(() => {
    if (!selected || chosen.length === 0) return [];
    // reachable set per domain (BFS over that domain's passable spaces),
    // then intersect across domains
    let combined: Map<string, number> | null = null;
    for (const [d, units] of byDomain) {
      const maxMove = Math.min(...units.map(budgetOf));
      const passable = (t: string) =>
        d === 'air' ? true : d === 'land' ? !TERR[t].water : TERR[t].water;
      const seen = new Map<string, number>([[selected, 0]]);
      let frontier = [selected];
      for (let dist = 1; dist <= Math.max(maxMove, 0); dist++) {
        const next: string[] = [];
        for (const cur of frontier) {
          for (const n of TERR[cur].connections) {
            if (seen.has(n) || !passable(n)) continue;
            seen.set(n, dist);
            // neutrals and hostile spaces are reachable destinations but never
            // expanded through (ships can't pass enemy-occupied zones)
            const blockedHere = d !== 'air' && (d === 'land' ? landBlocked : hostileSpaces).has(n);
            if (!view.neutrals.includes(n) && !blockedHere) next.push(n);
          }
        }
        frontier = next;
      }
      seen.delete(selected);
      // in noncombat, an air group must land legally — drop in-range spaces it
      // could not actually set down on (enemy/just-captured land, full carriers)
      if (d === 'air' && phase === 'noncombat') {
        for (const t of [...seen.keys()]) if (!airLandOk(t, units)) seen.delete(t);
      }
      if (combined === null) {
        combined = seen;
      } else {
        for (const k of [...combined.keys()]) {
          if (!seen.has(k)) combined.delete(k);
          else combined.set(k, Math.max(combined.get(k)!, seen.get(k)!));
        }
      }
    }
    return [...(combined ?? new Map()).entries()]
      .map(([tid, dist]) => ({ tid, dist }))
      .sort((a, b) => a.dist - b.dist || tname(a.tid).localeCompare(tname(b.tid)));
  }, [selected, selectedUnits, landBlocked]);

  // Blitz waypoint: armor moving 2 may pass THROUGH an empty enemy territory to
  // capture it in passing, then attack on. When the target is also directly
  // adjacent, shortest-path would go straight there, so offer an explicit "via"
  // — any land neighbour of the origin that also borders the target (live report:
  // wanted to blitz Libya→French Eq. Africa→Anglo-Sudan-Egypt).
  const armorBlitz = phase === 'combatMove' && chosen.length > 0 && chosen.every((u) => u.type === 'armor');

  // A land neighbour of the origin that armour can blitz THROUGH: enemy-controlled
  // and holding no enemy combat units (a lone AA gun / industrial complex is
  // captured in passing, not a blocker — mirrors engine movement.ts §13.20).
  const isBlitzable = (m: string): boolean => {
    if (TERR[m].water || view.neutrals.includes(m)) return false;
    const ts = view.territories[m];
    if (!ts || ts.owner === null || POWER_SIDE[ts.owner] === POWER_SIDE[you]) return false;
    return !ts.units.some(
      (u) => POWER_SIDE[u.owner] !== POWER_SIDE[you] && u.type !== 'factory' && u.type !== 'aaGun',
    );
  };

  // Blitz-and-return: a tank with 2 moves may blitz an empty enemy border
  // territory and roll back to its own starting space (India→Persia→India), a
  // legal move the engine allows but the destination BFS omits (start is never a
  // destination). Offer it as an explicit target when a blitzable neighbour exists
  // and the armour still has both moves (live report: 1 tank India→Persia→India).
  const blitzReturnVias = useMemo(() => {
    if (!armorBlitz || !selected || !chosen.every((u) => budgetOf(u) >= 2)) return [];
    return (TERR[selected]?.connections ?? []).filter(isBlitzable);
  }, [armorBlitz, selected, selectedUnits, view]);

  // Blitz waypoint: armor moving 2 may pass THROUGH an empty enemy territory to
  // capture it in passing, then attack on. When the target is also directly
  // adjacent, shortest-path would go straight there, so offer an explicit "via"
  // — any land neighbour of the origin that also borders the target (live report:
  // wanted to blitz Libya→French Eq. Africa→Anglo-Sudan-Egypt).
  const viaOptions = useMemo(() => {
    if (!armorBlitz || !selected || !dest) return [];
    // returning to start: only a real blitz (through empty enemy) is legal, so
    // restrict to blitzable neighbours (a friendly mid would be rejected).
    if (dest === selected) return blitzReturnVias;
    return (TERR[selected]?.connections ?? []).filter(
      (m) => m !== dest && !TERR[m].water && (TERR[m]?.connections ?? []).includes(dest),
    );
  }, [armorBlitz, selected, dest, blitzReturnVias]);

  // start space is only a legal destination for a blitz-and-return
  const destOptionsFull = useMemo(() => {
    if (armorBlitz && blitzReturnVias.length > 0 && selected && !destOptions.some((o) => o.tid === selected)) {
      return [...destOptions, { tid: selected, dist: 2 }];
    }
    return destOptions;
  }, [destOptions, armorBlitz, blitzReturnVias, selected]);

  // The dropdowns keep their state across selection changes, so a value chosen
  // for one group can survive into the next one and silently corrupt its move.
  // Reported case: a tank blitzes Libya→French Eq. Africa→Egypt, then infantry
  // in Libya are sent to the SAME destination — re-picking Egypt fires no change
  // event, so the stale `via` was still applied and the engine rejected the move
  // as "infantry cannot move 2" until the page was reloaded. Always drive the
  // move off what is actually on offer right now; stale state then self-corrects
  // instead of leaking into the action.
  const effDest = destOptionsFull.some((o) => o.tid === dest) ? dest : '';
  const effVia = viaOptions.includes(via) ? via : '';
  const sbrOffered = phase === 'combatMove' && chosen.length > 0 && chosen.every((u) => u.type === 'bomber');
  const effSbr = sbrOffered && sbr;

  // Air route choice. Enemy AA fires at planes flying OVER its territory, not
  // just into it (spec §4.4), so the straight-line path can cost planes a
  // detour would not. When the shortest route crosses enemy AA and a clear one
  // exists within every plane's remaining move, offer both, defaulting to the
  // clear one (live report: Finland Norway→Ukraine was only ever routed over
  // Karelia's AA, never via the Baltic and East Europe).
  const [airRoute, setAirRoute] = useState<'safe' | 'direct'>('safe');
  const airUnits = byDomain.get('air') ?? [];
  const airChoice = useMemo(() => {
    if (!selected || !effDest || airUnits.length === 0) return null;
    const aaSpaces = new Set<string>();
    for (const [t, ts] of Object.entries(view.territories)) {
      if (!TERR[t].water && t !== effDest &&
        ts.units.some((u) => u.type === 'aaGun' && POWER_SIDE[u.owner] !== POWER_SIDE[you])) aaSpaces.add(t);
    }
    const direct = shortestPath(selected, effDest, view.neutrals, 'air');
    if (!direct) return null;
    const overAa = direct.slice(1, -1).filter((t) => aaSpaces.has(t));
    if (overAa.length === 0) return null;
    const safe = shortestPath(selected, effDest, view.neutrals, 'air', aaSpaces);
    const budget = Math.min(...airUnits.map(budgetOf));
    if (!safe || safe.length - 1 > budget) return null;
    return { direct, safe, overAa };
  }, [selected, effDest, selectedUnits, view, you]);

  // transports in adjacent sea zones we could load onto
  // bulk loading: distribute the chosen land units across a zone's transports
  // (2 infantry per boat, armor/AA need an empty one — no mixing in Classic)
  const loadPlans = useMemo(() => {
    if (!selected || chosen.length === 0 || TERR[selected].water) return [];
    const landChosen = chosen.filter((u) => ['infantry', 'armor', 'aaGun'].includes(u.type));
    if (landChosen.length === 0) return [];
    const plans: { zone: string; loads: { transportId: number; unitIds: number[] }[]; loaded: number }[] = [];
    for (const z of TERR[selected].connections) {
      if (!TERR[z].water) continue;
      const zoneUnits = view.territories[z]?.units ?? [];
      const isInfCargo = (ids: number[]) =>
        ids.every((id) => zoneUnits.find((u) => u.id === id)?.type === 'infantry');
      // empty boats take 2 infantry or 1 heavy; a boat already carrying one
      // infantry has room for exactly one more infantry (no mixing in Classic)
      // A transport can load before, during, OR after it sails (spec §5.2) — even
      // at its final sea zone, to then unload in place — so movesUsed is NOT a
      // barrier (live report: couldn't load a 2nd unit after the boat used both
      // moves). Only UNLOADING ends a transport's turn.
      const canStillLoad = (u: (typeof zoneUnits)[number]) => !u.unloaded;
      const empty = zoneUnits.filter(
        (u) => u.type === 'transport' && u.owner === you && u.cargo.length === 0 && canStillLoad(u),
      );
      const halfFull = zoneUnits.filter(
        (u) => u.type === 'transport' && u.owner === you && canStillLoad(u) &&
          u.cargo.length === 1 && isInfCargo(u.cargo),
      );
      if (empty.length === 0 && halfFull.length === 0) continue;
      const inf = landChosen.filter((u) => u.type === 'infantry');
      const heavy = landChosen.filter((u) => u.type !== 'infantry');
      const loads: { transportId: number; unitIds: number[] }[] = [];
      for (const b of halfFull) {
        if (inf.length > 0) loads.push({ transportId: b.id, unitIds: [inf.shift()!.id] });
      }
      for (const b of empty) {
        if (heavy.length > 0) loads.push({ transportId: b.id, unitIds: [heavy.shift()!.id] });
        else if (inf.length > 0) loads.push({ transportId: b.id, unitIds: inf.splice(0, 2).map((u) => u.id) });
        else break;
      }
      const loaded = loads.reduce((s, l) => s + l.unitIds.length, 0);
      if (loaded > 0) plans.push({ zone: z, loads, loaded });
    }
    return plans;
  }, [selected, selectedUnits, view]);

  const transports = selected && TERR[selected].water
    ? view.territories[selected].units.filter((u) => u.type === 'transport' && u.owner === you && u.cargo.length > 0)
    : [];

  // a coastal land territory whose chosen land units have nowhere to load is the
  // #1 source of "how do I put infantry on a transport?" confusion — sea zones
  // never appear in the move dropdown (land can't enter water on its own), so
  // without a hint the player is simply stuck (reported turns 89/163).
  const coastalLand = !!selected && !TERR[selected].water &&
    TERR[selected].connections.some((z) => TERR[z].water);
  const haveLandChosen = chosen.some((u) => ['infantry', 'armor', 'aaGun'].includes(u.type));
  // Live report "HOW DO YOU PUT unit on transport?": the Load button only appears
  // once land units are ticked, and selecting the boat itself says nothing about
  // loading — so with nothing ticked, point at the step that's missing.
  const roomyTransport = (u: GameState['territories'][string]['units'][number]) =>
    u.type === 'transport' && u.owner === you && !u.unloaded && u.cargo.length < 2;
  const landHere = !!selected && !TERR[selected].water &&
    units.some((u) => ['infantry', 'armor', 'aaGun'].includes(u.type));
  const boatNextDoor = coastalLand && TERR[selected!].connections.some(
    (z) => TERR[z].water && (view.territories[z]?.units ?? []).some(roomyTransport),
  );
  const boatHere = !!selected && TERR[selected].water &&
    view.territories[selected].units.some(roomyTransport);
  // Adjacent coasts where unloading would start a battle: enemy-owned AND
  // defended. An undefended enemy coast is just a walk-in capture, so warning
  // about it would be noise.
  const beachheads = selected && TERR[selected].water
    ? TERR[selected].connections.filter((n) => !TERR[n].water
        && (view.territories[n]?.units ?? []).some((u) => POWER_SIDE[u.owner] !== POWER_SIDE[you]
          && u.type !== 'factory' && u.type !== 'aaGun'))
    : [];

  return (
    <div style={box}>
      <b>{phase === 'combatMove' ? 'Combat movement' : 'Noncombat movement'}</b>
      {!selected && <div>Click one of your territories/sea zones on the map, then tick units below the map.</div>}
      {selected && (
        <div>
          <div>{tname(selected)} — {chosen.length} unit(s) selected.</div>
          {chosen.length > 0 && (
            <div>
              <select value={effDest} onChange={(e) => {
                const v = e.target.value;
                setDest(v);
                // Blitz-and-return (dest === origin) has no "direct route" — the
                // via dropdown lists only blitz targets, so a blank `via` would
                // leave the Move button silently disabled (live report: "Move
                // shows no reaction"). Default to the (usually only) blitz target.
                setVia(v === selected && blitzReturnVias.length ? blitzReturnVias[0] : '');
                setAirRoute('safe');
              }}>
                <option value="">— destination —</option>
                {destOptionsFull.map((o) => (
                  <option key={o.tid} value={o.tid}>
                    {o.tid === selected ? `${tname(o.tid)} — blitz & return` : `${tname(o.tid)} (${o.dist})`}
                  </option>
                ))}
              </select>
              {viaOptions.length > 0 && (
                <select value={effVia} onChange={(e) => setVia(e.target.value)} style={{ marginLeft: 6 }}
                  title="Blitz through an empty enemy territory (captured in passing) on the way to the target">
                  {effDest !== selected && <option value="">direct route</option>}
                  {viaOptions.map((m) => (
                    <option key={m} value={m}>via {tname(m)}</option>
                  ))}
                </select>
              )}
              {airChoice && (
                <select value={airRoute} onChange={(e) => setAirRoute(e.target.value as 'safe' | 'direct')}
                  style={{ marginLeft: 6 }} title="Enemy AA guns fire at planes flying over their territory">
                  <option value="safe">
                    planes via {airChoice.safe.slice(1, -1).map(tname).join(', ')} (avoids AA, {airChoice.safe.length - 1} moves)
                  </option>
                  <option value="direct">
                    planes over {airChoice.overAa.map(tname).join(', ')} (AA fires, {airChoice.direct.length - 1} moves)
                  </option>
                </select>
              )}
              {sbrOffered && (
                <label style={{ marginLeft: 8 }}>
                  <input type="checkbox" checked={effSbr} onChange={(e) => setSbr(e.target.checked)} /> SBR
                </label>
              )}
              <button style={primary} disabled={!effDest || (effDest === selected && !effVia)}
                onClick={() => {
                  // one engine move per domain (mixed selections split automatically).
                  // Neutrals are always avoided: land can never pass through them and
                  // air overflight triggers the 3-IPC violation (route manually if wanted).
                  const moves: Action[] = [];
                  for (const [d, units] of byDomain) {
                    // honour an explicit blitz waypoint for the land group
                    const path = effVia && d === 'land'
                      ? [selected, effVia, effDest]
                      : d === 'air' && airChoice
                      ? (airRoute === 'safe' ? airChoice.safe : airChoice.direct)
                      : shortestPath(
                          selected, effDest, view.neutrals, d,
                          d === 'air' ? new Set<string>() : d === 'land' ? landBlocked : hostileSpaces,
                        );
                    if (!path) { return; }
                    moves.push({
                      kind: 'move', unitIds: units.map((u) => u.id), path,
                      ...(effSbr && d === 'air' ? { sbr: true } : {}),
                    });
                  }
                  act(moves);
                }}>
                Move ▸
              </button>
            </div>
          )}
          {loadPlans.map((plan) => (
            <div key={plan.zone}>
              <button style={btn}
                onClick={() => act(plan.loads.map((l) => ({ kind: 'load' as const, unitIds: l.unitIds, transportId: l.transportId })))}>
                Load {plan.loaded} unit{plan.loaded === 1 ? '' : 's'} onto {plan.loads.length} transport{plan.loads.length === 1 ? '' : 's'} in {tname(plan.zone)}
              </button>
              {plan.loaded < chosen.filter((u) => ['infantry', 'armor', 'aaGun'].includes(u.type)).length && (
                // Revised players expect "1 infantry + 1 tank"; Classic forbids
                // mixing (p. 16), so say why the rest stayed behind.
                <span style={{ fontSize: 12, opacity: 0.7 }}>
                  {' '}(not enough transport space for the rest — each transport carries
                  2 infantry, OR 1 tank, OR 1 AA gun; tanks and infantry can’t share a boat)
                </span>
              )}
            </div>
          ))}
          {coastalLand && haveLandChosen && loadPlans.length === 0 && (
            <div style={{ fontSize: 12, opacity: 0.75, marginTop: 4 }}>
              To put these on a transport, one of your transports must already be
              in an adjacent sea zone with room aboard (a boat that has already
              unloaded this turn can’t take on more cargo).
              (Land units can’t move into a sea zone on their own, so sea zones
              don’t show up in the destination list.)
            </div>
          )}
          {chosen.length === 0 && landHere && boatNextDoor && (
            <div style={{ fontSize: 12, opacity: 0.75, marginTop: 4 }}>
              Your transport is next to this territory. Tick the infantry, tank or AA
              gun you want to ship (below the map) and a “Load” button appears here.
            </div>
          )}
          {chosen.length === 0 && boatHere && (
            <div style={{ fontSize: 12, opacity: 0.75, marginTop: 4 }}>
              To load this transport, click the coastal territory where your troops
              are, tick them below the map, and press “Load”. Then come back here to
              sail the transport and unload. Each transport carries 2 infantry, OR
              1 tank, OR 1 AA gun.
            </div>
          )}
          {phase === 'combatMove' && beachheads.length > 0 && (
            // Warn BEFORE the troops are committed, not once the battle has
            // started. The battle panel already explains the rule, but by then the
            // decision is made — live report 43ybach57afjh7ff item 27 argued the
            // rule itself, having met it from the wrong side of the beach.
            <div style={{ fontSize: 12, marginBottom: 6, color: '#fd8' }}>
              ⚠ Landing on {beachheads.map(tname).join(' or ')} starts an amphibious
              assault: once ashore, nothing on either side may retreat — not the
              troops, not the tanks, not your supporting aircraft (FAQ p. 1).
            </div>
          )}
          {transports.length > 1 && (
            <div style={{ borderBottom: '1px solid #456', paddingBottom: 6, marginBottom: 6 }}>
              <b>Unload ALL {transports.length} transports</b> ({transports.reduce((s, t) => s + t.cargo.length, 0)} units) to:
              {TERR[selected].connections.filter((n) => !TERR[n].water).map((n) => (
                <button key={n} style={primary}
                  onClick={() => act(transports.map((tr) => ({ kind: 'offload' as const, transportId: tr.id, to: n })))}>
                  {tname(n)}
                </button>
              ))}
            </div>
          )}
          {transports.slice(0, 6).map((tr) => (
            <div key={tr.id}>
              Transport #{tr.id} ({tr.cargo.length} aboard) unload to:
              {TERR[selected].connections.filter((n) => !TERR[n].water).map((n) => (
                <button key={n} style={btn} onClick={() => act({ kind: 'offload', transportId: tr.id, to: n })}>
                  {tname(n)}
                </button>
              ))}
            </div>
          ))}
          {transports.length > 6 && (
            <div style={{ fontSize: 12, opacity: 0.7 }}>
              …and {transports.length - 6} more — use “Unload ALL” above.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function CombatPanel({ view, legal, act }: { view: GameState; legal: Action[]; act: (a: Action | Action[]) => void }) {
  const battles = legal.filter((a) => a.kind === 'startBattle') as Extract<Action, { kind: 'startBattle' }>[];
  const offloads = legal.filter((a) => a.kind === 'offload') as Extract<Action, { kind: 'offload' }>[];
  // Rockets (spec §8, tech 2) fire in this phase and nowhere else. The engine has
  // always accepted the shot; before this the UI never offered it, so a player who
  // developed Rockets simply could not use them (live report).
  const rockets = legal.filter((a) => a.kind === 'rocketAttack') as Extract<Action, { kind: 'rocketAttack' }>[];
  return (
    <div style={box}>
      <b>Conduct combat</b>
      {battles.length === 0 && offloads.length === 0 && rockets.length === 0 && <div>No battles pending.</div>}
      {battles.map((a) => (
        <button key={a.territory} style={primary} onClick={() => act(a)}>
          Resolve battle: {tname(a.territory)}
        </button>
      ))}
      {offloads.map((a, i) => (
        <button key={i} style={btn} onClick={() => act(a)}>
          Unload transport #{a.transportId} → {tname(a.to)}
        </button>
      ))}
      {rockets.length > 0 && (
        <div style={{ marginTop: 8, borderTop: '1px solid #445', paddingTop: 8 }}>
          <b>🚀 Rocket attack</b>
          <div style={{ fontSize: 12, opacity: 0.85, margin: '2px 0 4px' }}>
            One free shot per turn: an AA gun of yours fires at an enemy industrial
            complex within 3 spaces. Roll 1 die — that power pays the bank that many IPCs.
          </div>
          {rockets.map((a, i) => (
            <button key={i} style={btn} onClick={() => act(a)}>
              Fire from {tname(a.from)} → {tname(a.target)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function BattlePanel({
  view, you, legal, act, error, busy,
}: {
  view: GameState; you: Power; legal: Action[]; act: (a: Action | Action[]) => void;
  error: string | null; busy: boolean;
}) {
  const b = view.battle!;
  const ts = view.territories[b.territory];
  const ph = b.pendingHits[0];
  const myDecision = legal.length > 0;

  // group eligible casualties by (owner, type) with count steppers, pre-filled
  // cheapest-first — the common case becomes a single Confirm click
  const groups = useMemo(() => {
    if (!ph) return [];
    const m = new Map<string, { owner: Power; type: UnitType; ids: number[] }>();
    for (const id of ph.eligible) {
      const u = ts.units.find((x) => x.id === id);
      if (!u) continue;
      const k = `${u.owner}:${u.type}`;
      if (!m.has(k)) m.set(k, { owner: u.owner, type: u.type as UnitType, ids: [] });
      m.get(k)!.ids.push(id);
    }
    return [...m.values()].sort((a, c) => UNITS[a.type].cost - UNITS[c.type].cost);
  }, [ph?.eligible?.join(','), view.globalTurn]);

  const cheapestFill = (): Record<string, number> => {
    const fill: Record<string, number> = {};
    let left = ph?.hits ?? 0;
    for (const g of groups) {
      const take = Math.min(left, g.ids.length);
      fill[`${g.owner}:${g.type}`] = take;
      left -= take;
    }
    return fill;
  };
  const [counts, setCounts] = useState<Record<string, number>>({});
  const phKey = ph ? `${b.territory}:${b.round}:${ph.hits}:${ph.eligible.length}` : '';
  const lastKey = useRef('');
  if (ph && phKey !== lastKey.current) {
    lastKey.current = phKey;
    setCounts(cheapestFill());
  }
  // The fight-on / retreat buttons appear the instant the last casualty is
  // confirmed, and "Fight another round" is the highlighted one — so a second
  // click meant for the casualty panel can press the attack for you. Hold the
  // decision buttons for a beat after they first appear. (Live report
  // scyqv5vuez2gou0h item 23: a sea battle rolled into round 2 although the
  // player wanted to retreat; the engine had offered the choice.)
  const decisionKey = myDecision && !ph ? `${b.territory}:${b.round}:${b.stage}` : '';
  const [armedKey, setArmedKey] = useState('');
  useEffect(() => {
    if (!decisionKey) return;
    const t = setTimeout(() => setArmedKey(decisionKey), 700);
    return () => clearTimeout(t);
  }, [decisionKey]);
  const armed = armedKey === decisionKey;
  // Amphibious land battles never offer a retreat (rulebook p. 15; FAQ p. 1) —
  // say so up front instead of silently rolling round after round.
  const fightToDeath = b.amphibious && !TERR[b.territory].water;
  const total = groups.reduce((s, g) => s + (counts[`${g.owner}:${g.type}`] ?? 0), 0);
  const pickedIds = groups.flatMap((g) => g.ids.slice(0, counts[`${g.owner}:${g.type}`] ?? 0));

  return (
    <div style={{ ...box, border: '2px solid #c0392b' }}>
      <b>Battle: {tname(b.territory)}</b> (round {b.round})
      {error && <div style={{ color: '#ff9' }}>⚠ {error}</div>}
      {fightToDeath && (
        <div style={{ fontSize: 13, opacity: 0.85 }}>
          Amphibious assault — a fight to the death, no retreat for either side.
        </div>
      )}
      {!myDecision && <div>Waiting for the other side…</div>}
      {myDecision && ph && (
        <div>
          {/* Name the power you are deciding FOR. Live report p1xncpi2kwtw50rt
              item 21: "Now I'm playing against myself. When I have to choose
              casualties, state which power I'm choosing for." In a hotseat game
              one browser holds every seat, so "defending units" alone does not
              say whose army is about to lose men — and the choice is made twice
              in the same battle, once per side. `legal` is computed for `you`,
              so when this panel is live `you` IS the deciding seat. */}
          <div style={{ color: POWER_COLOR[you], fontWeight: 600 }}>
            {POWER_NAME[you]} casualties — {ph.side === 'defender' ? 'defending' : 'attacking'}
          </div>
          <div>
            Choose <b>{ph.hits}</b> casualt{ph.hits === 1 ? 'y' : 'ies'} — selected {total}:
          </div>
          {groups.map((g) => {
            const k = `${g.owner}:${g.type}`;
            const n = counts[k] ?? 0;
            const set = (v: number) => setCounts({ ...counts, [k]: Math.max(0, Math.min(g.ids.length, v)) });
            return (
              <div key={k} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, margin: '3px 0' }}>
                <span style={{ minWidth: 170, flex: '1 1 auto' }}>{UNIT_NAME[g.type]} ({POWER_NAME[g.owner]}) ×{g.ids.length}</span>
                <span style={{ display: 'flex', alignItems: 'center', gap: 6, flex: '0 0 auto' }}>
                  <button style={btn} onClick={() => set(0)}>none</button>
                  <button style={btn} onClick={() => set(n - 1)}>−</button>
                  <b style={{ minWidth: 22, textAlign: 'center' }}>{n}</b>
                  <button style={btn} onClick={() => set(n + 1)}>+</button>
                  <button style={btn} onClick={() => set(g.ids.length)}>all</button>
                </span>
              </div>
            );
          })}
          <div>
            <button style={btn} onClick={() => setCounts(cheapestFill())}>cheapest first</button>
            <button style={primary} disabled={total !== ph.hits || busy}
              onClick={() => act({ kind: 'chooseCasualties', unitIds: pickedIds })}>
              Confirm {total}/{ph.hits}
            </button>
          </div>
        </div>
      )}
      {myDecision && !ph && (
        <div>
          <div style={{ color: POWER_COLOR[you], fontWeight: 600 }}>
            {POWER_NAME[you]} — {b.stage === 'retreatDecision' ? 'fight on or retreat?' : 'your decision'}
          </div>
          {legal.map((a, i) => (
            <button key={i} style={{ ...(a.kind === 'continueBattle' ? primary : btn), opacity: armed ? 1 : 0.5 }}
              disabled={busy || !armed} onClick={() => act(a)}>
              {labelBattleAction(a, b.territory)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function labelBattleAction(a: Action, battleTerritory: string): string {
  switch (a.kind) {
    case 'continueBattle': return 'Fight another round';
    // an all-air attack retreats "to" the battle space — the planes just break off and
    // land in noncombat movement, so name the action for what it actually does
    case 'retreat': return a.to === battleTerritory
      ? 'Break off the attack (planes land later)'
      : `Retreat to ${tname(a.to)}`;
    case 'pass': return 'Keep subs in the fight';
    case 'withdrawSubs': return `Withdraw subs to ${tname(a.to)}`;
    case 'chooseCasualties': return 'Choose casualties';
    default: return a.kind;
  }
}

function MobilizePanel({ view, you, act, selected, busy }: {
  view: GameState; you: Power; act: (a: Action | Action[]) => void; selected: string | null; busy: boolean;
}) {
  const pending = view.purchases;
  const counts = new Map<UnitType, number>();
  for (const p of pending) counts.set(p.type, (counts.get(p.type) ?? 0) + 1);

  // Every complex this power can actually build at right now (spec §9.2–9.3):
  // owned since turn start, still ours, and under its production cap if limited.
  // Mirrors the engine so we never offer a button the server will reject; the
  // engine stays the authority.
  const sites = view.turnStartFactories.filter((t) => {
    const ts = view.territories[t];
    if (!ts || ts.owner !== you) return false;
    const f = ts.units.find((u) => u.type === 'factory' && u.owner === you);
    if (!f) return false;
    if (f.factoryLimited && (view.placedThisTurn[t] ?? 0) >= Math.max(1, TERR[t]?.ipc ?? 0)) return false;
    return true;
  });
  // units a complex can still take this turn: limited ones cap at their IPC value
  const room = (t: string): number => {
    const f = view.territories[t]?.units.find((u) => u.type === 'factory' && u.owner === you);
    return f?.factoryLimited ? Math.max(1, TERR[t]?.ipc ?? 0) - (view.placedThisTurn[t] ?? 0) : Infinity;
  };
  // ships go in a friendly sea zone next to one of those complexes — ALL of them,
  // not just the first: West US touches both the Gulf and the Pacific.
  const isEnemyHere = (tid: string) =>
    view.territories[tid]?.units.some((u) => SIDE_OF[u.owner] !== SIDE_OF[you]) ?? false;
  const seaSites: { factory: string; zone: string }[] = [];
  for (const f of sites) {
    for (const z of TERR[f]?.connections ?? []) {
      if (TERR[z]?.water && !isEnemyHere(z)) seaSites.push({ factory: f, zone: z });
    }
  }

  // Destinations for one pending unit type, best-first: the territory the player
  // has selected sorts to the front, but the list NEVER depends on there being a
  // selection — clicking a territory toggles it off again, and a panel that only
  // works while something is selected is a dead end with no error to react to
  // (a live report: "couldn't place carriers in East US", 2026-09-19).
  // `max` = how many of this type the target can take at once, so the "all N"
  // button (one batched action, all-or-nothing) never asks for more than fits.
  type PlaceAction = Extract<Action, { kind: 'place' }>;
  const targets = (t: UnitType): { key: string; label: string; action: PlaceAction; max: number }[] => {
    if (t === 'factory') {
      // legal anywhere owned since turn start — far too many to list, so this one
      // stays selection-driven (and says so when nothing is selected).
      if (!selected || TERR[selected]?.water) return [];
      const ts = view.territories[selected];
      if (ts?.owner !== you || !view.turnStartFriendly.includes(selected)) return [];
      if (ts.units.some((u) => u.type === 'factory')) return [];
      return [{
        key: selected, label: `place in ${tname(selected)}`,
        action: { kind: 'place', type: t, territory: selected },
        max: 1,
      }];
    }
    if (UNITS[t].domain === 'sea') {
      return seaSites
        .slice()
        .sort((a, b) => Number(b.zone === selected || b.factory === selected)
          - Number(a.zone === selected || a.factory === selected))
        .map(({ factory, zone }) => ({
          key: `${factory}|${zone}`,
          label: seaSites.length > 1 ? `place in ${tname(zone)} (via ${tname(factory)})` : `place in ${tname(zone)}`,
          action: { kind: 'place', type: t, territory: factory, seaZone: zone },
          max: room(factory),
        }));
    }
    return sites
      // one AA gun per territory (spec §9.2)
      .filter((f) => t !== 'aaGun' || !view.territories[f].units.some((u) => u.type === 'aaGun'))
      .slice()
      .sort((a, b) => Number(b === selected) - Number(a === selected))
      .map((f) => ({
        key: f, label: `place in ${tname(f)}`,
        action: { kind: 'place', type: t, territory: f },
        max: t === 'aaGun' ? 1 : room(f),
      }));
  };

  // A row with no buttons must always say WHY — an unexplained empty row is the
  // dead end this panel used to have.
  const whyNowhere = (t: UnitType): string => {
    if (t === 'factory') {
      return selected
        ? `${tname(selected)} can't take a complex (you must have owned it since your turn began, and it can only hold one)`
        : 'click the territory you want it in (any land you have owned since your turn began)';
    }
    if (sites.length === 0) return 'you have no complex able to build this turn';
    if (t === 'aaGun') return 'each of your complexes already has an AA gun (one per territory)';
    if (UNITS[t].domain === 'sea') return 'every sea zone next to your complexes is enemy-occupied';
    return 'nowhere legal to put it';
  };

  return (
    <div style={box}>
      <b>Place new units</b> — {pending.length} to place.
      {sites.length === 0 && (
        <div style={{ fontSize: 12, color: '#e8b04b', marginTop: 4 }}>
          You have no complex able to build this turn — these units are forfeited when the phase ends.
        </div>
      )}
      {[...counts.entries()].map(([t, n]) => {
        const dests = targets(t);
        return (
          <div key={t} style={{ marginTop: 4 }}>
            {n}× {UNIT_NAME[t]}
            {dests.map((d) => {
              const m = Math.min(n, d.max);
              return (
                <span key={d.key}>
                  <button style={btn} disabled={busy} onClick={() => act(d.action)}>{d.label}</button>
                  {m > 1 && (
                    <button style={btn} disabled={busy}
                      onClick={() => act({ ...d.action, count: m })}>
                      all {m}
                    </button>
                  )}
                </span>
              );
            })}
            {dests.length === 0 && (
              <span style={{ fontSize: 12, opacity: 0.7, marginLeft: 6 }}>— {whyNowhere(t)}</span>
            )}
          </div>
        );
      })}
      <div style={{ fontSize: 12, opacity: 0.7, marginTop: 6 }}>Ending the phase forfeits unplaced units (and collects income).</div>
    </div>
  );
}
