import { useEffect, useState } from 'react';
import type { Power, Side } from '../engine/types';
import { SIDE_OF, TURN_ORDER } from '../engine/types';
import { saveTokens } from './client';
import { POWER_NAME } from './theme';

export function Lobby() {
  const [creating, setCreating] = useState(false);
  const [result, setResult] = useState<{ gameId: string; invites: Record<Power, string> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [aiPowers, setAiPowers] = useState<Power[]>([]);
  const [emails, setEmails] = useState<Partial<Record<Power, string>>>({});
  const [plays, setPlays] = useState<number | null>(null);
  // House rule, off by default (live report banrukm6f4fe129o). Only offered on
  // this path — the rated vs-AI ladder below keeps the standard conditions.
  const [alliedEconWin, setAlliedEconWin] = useState<number | null>(null);
  // Second house rule, same path and same reasoning (live report vyha1uq5azhz9ay6).
  const [heavyBombersBestOfTwo, setHeavyBombers] = useState(false);
  const [axisEconVictory, setAxisEconVictory] = useState(true);

  // Best-effort games-played counter from the shared hub (framework v0.11).
  useEffect(() => {
    let cancelled = false;
    fetch('https://games-hub-5vo.pages.dev/stats?game=axis-and-allies')
      .then((r) => r.json() as Promise<{ count?: number }>)
      .then((d) => { if (!cancelled && typeof d.count === 'number') setPlays(d.count); })
      .catch(() => { /* a counter must never break the lobby */ });
    return () => { cancelled = true; };
  }, []);

  const create = async () => {
    setCreating(true);
    setError(null);
    try {
      const cleaned: Partial<Record<Power, string>> = {};
      for (const p of TURN_ORDER) {
        const e = emails[p]?.trim();
        if (e && !aiPowers.includes(p)) cleaned[p] = e;
      }
      const r = await fetch('/api/games', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ aiPowers, emails: cleaned, alliedEconWin, heavyBombersBestOfTwo, axisEconVictory }),
      });
      const data = (await r.json()) as { gameId: string; invites: Record<Power, string>; error?: string };
      if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
      setResult(data);
      // hotseat wallet holds only HUMAN seats — AI seats play themselves
      const tokens: Record<string, string> = {};
      for (const p of TURN_ORDER) {
        if (!aiPowers.includes(p)) tokens[p] = new URL(data.invites[p]).searchParams.get('t')!;
      }
      saveTokens(data.gameId, tokens);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCreating(false);
    }
  };

  // Rated vs-AI: the human controls every power on `humanSide`; the server-driven
  // AI controls every opposing power as a leaderboard opponent (identity
  // ai:axis-and-allies:<key>). Navigates straight to one of the human's seats;
  // PlayPage attaches the signed-in identity so the result counts.
  // Key is standard@16 as of 2026-12-08 — the AI no longer throws the last
  // defender of one of its own income territories into an attack, so the square
  // it just emptied is not a free walk-in for you next turn. Before that,
  // standard@15 — the AI garrisons its own income
  // territory instead of marching past it, so an Axis player has to fight for
  // the production it grabs rather than just walking back in. Before that,
  // standard@14 — the four spare industrial complexes in
  // the set are now a shared, enforced limit instead of four per power. Before
  // that, standard@13 — warships now escort the transports
  // that actually need them, not whichever zone they happen to share. Before
  // that, standard@12 — the AI chooses WHICH ocean to
  // fight in. It used to attack the first sea zone the territory file listed
  // that it reckoned it could beat, which is how Germany opened by sending two
  // fighters and a bomber across the Atlantic to sink a single transport;
  // targets are now ranked by what clearing them destroys. Fresh rating so the
  // change does not drag the old one. (@11 was the parked-aircraft fix
  // 2026-10-21 — the AI stops leaving its aircraft
  // somewhere they can be taken cheaply. Planes parked on a square an enemy can
  // reach, with no infantry of ours standing in front of them, now fly to a
  // safer field; the old rule left any plane alone that had not fought and was
  // on friendly ground, and only looked for enemy troops arriving overland, so
  // a coastal airfield with an invasion fleet offshore read as perfectly safe.)
  // (@10 was the
  // new-transport escort 2026-10-18, @9 the deck-space and escort guards
  // 2026-10-18, @8 the capital-rally garrison fix 2026-10-15, @7 ocean choice
  // 2026-09-20, @6 port-blockade air 2026-08-18, @5 the carrier-casualty fix
  // 2026-08-14, @4 complex siting 2026-08-12, @3 the sealift-feasibility gate
  // and @2 the Allied garrison fix, both 2026-07-26.)
  const createVsAi = async (humanSide: Side) => {
    setCreating(true);
    setError(null);
    try {
      const humanPowers = TURN_ORDER.filter((p) => SIDE_OF[p] === humanSide);
      const aiPwrs = TURN_ORDER.filter((p) => SIDE_OF[p] !== humanSide);
      const ai: Partial<Record<Power, string>> = {};
      for (const p of aiPwrs) ai[p] = 'standard@16';
      const r = await fetch('/api/games', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ai }),
      });
      const data = (await r.json()) as { gameId: string; invites: Record<Power, string>; error?: string };
      if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
      // Wallet holds only the human side's seats — AI seats play themselves.
      const tokens: Record<string, string> = {};
      for (const p of humanPowers) tokens[p] = new URL(data.invites[p]).searchParams.get('t')!;
      saveTokens(data.gameId, tokens);
      // Open the board as the human side's first power.
      const first = humanPowers[0]!;
      window.location.assign(data.invites[first].replace(/^https?:\/\/[^/]+/, ''));
    } catch (e) {
      setError((e as Error).message);
      setCreating(false);
    }
  };

  return (
    <div style={{ maxWidth: 640, margin: '4rem auto', padding: 16 }}>
      <h1>Axis &amp; Allies Classic</h1>
      {plays !== null && (
        <p style={{ color: '#8ab', fontSize: 13, marginTop: -8 }}>{plays.toLocaleString()} games played</p>
      )}
      <p>Online async, 2–5 players. One seat per power; share each invite link with whoever plays that power (one player may hold several). Hotseat: just open the game yourself — this browser keeps all five seats.</p>
      {!result && (
        <div>
          <fieldset style={{ border: '1px solid #4a6', borderRadius: 8, marginBottom: 14 }}>
            <legend>Play vs AI — rated</legend>
            <p style={{ fontSize: 13, opacity: 0.85, margin: '4px 8px' }}>
              You command one whole side; the AI commands the other. Sign in first
              so your result counts on the leaderboard.
            </p>
            <div style={{ display: 'flex', gap: 10, margin: '4px 8px 8px' }}>
              <button disabled={creating} onClick={() => createVsAi('allies')}
                style={{ fontSize: 16, padding: '8px 16px', borderRadius: 8, cursor: 'pointer' }}>
                {creating ? 'Creating…' : 'Play Allies vs AI Axis'}
              </button>
              <button disabled={creating} onClick={() => createVsAi('axis')}
                style={{ fontSize: 16, padding: '8px 16px', borderRadius: 8, cursor: 'pointer' }}>
                {creating ? 'Creating…' : 'Play Axis vs AI Allies'}
              </button>
            </div>
          </fieldset>
          <fieldset style={{ border: '1px solid #456', borderRadius: 8, marginBottom: 14 }}>
            <legend>AI opponents (attacks with air support and amphibious landings; strongest as Axis)</legend>
            {TURN_ORDER.map((p) => (
              <label key={p} style={{ display: 'inline-block', margin: '4px 10px' }}>
                <input
                  type="checkbox"
                  checked={aiPowers.includes(p)}
                  onChange={(e) =>
                    setAiPowers(e.target.checked
                      ? [...aiPowers, p]
                      : aiPowers.filter((x) => x !== p))}
                />{' '}
                {POWER_NAME[p]}
              </label>
            ))}
          </fieldset>
          <fieldset style={{ border: '1px solid #456', borderRadius: 8, marginBottom: 14 }}>
            <legend>House rule: Allied economic victory (optional)</legend>
            <p style={{ fontSize: 13, opacity: 0.8, margin: '4px 8px' }}>
              In the standard game only the Axis can win on production (at 84).
              The Allies must take both Berlin and Tokyo, which can be a long
              grind once the result is already decided. Turn this on and the
              Allies also win by reaching a combined production of their own.
              They start at 90 of the 147 income on the board.
            </p>
            <p style={{ fontSize: 13, opacity: 0.8, margin: '4px 8px' }}>
              This works against the AI too: tick the powers the AI should play
              under "AI opponents" above, then use "Create a new game" below. The rated
              "Play vs AI" buttons at the top always use the standard rules.
            </p>
            <label style={{ display: 'block', margin: '4px 10px' }}>
              <span style={{ display: 'inline-block', minWidth: 130 }}>Allied win at</span>
              <select
                value={alliedEconWin ?? ''}
                onChange={(e) => setAlliedEconWin(e.target.value ? Number(e.target.value) : null)}
              >
                <option value="">Off — standard rules</option>
                <option value="110">110 IPCs</option>
                <option value="115">115 IPCs</option>
                <option value="120">120 IPCs</option>
              </select>
            </label>
          </fieldset>
          <fieldset style={{ border: '1px solid #456', borderRadius: 8, marginBottom: 14 }}>
            <legend>House rule: tamer Heavy Bombers (optional)</legend>
            <p style={{ fontSize: 13, opacity: 0.8, margin: '4px 8px' }}>
              In the standard game a Heavy Bomber rolls three dice and every one
              that hits counts, so a single bomber is worth two hits on average —
              by far the biggest prize on the technology table. Turn this on and a
              Heavy Bomber rolls two dice and keeps the best one instead: it hits
              much more often than an ordinary bomber, but never more than once.
            </p>
            <label style={{ display: 'block', margin: '4px 10px' }}>
              <input
                type="checkbox"
                checked={heavyBombersBestOfTwo}
                onChange={(e) => setHeavyBombers(e.target.checked)}
              />{' '}
              Heavy Bombers roll two dice and keep the best
            </label>
          </fieldset>
          <fieldset style={{ border: '1px solid #456', borderRadius: 8, marginBottom: 14 }}>
            <legend>House rule: no Axis economic victory (optional)</legend>
            <p style={{ fontSize: 13, opacity: 0.8, margin: '4px 8px' }}>
              In the standard game the Axis win the moment their combined
              production reaches 84 at the end of a round, which often settles
              the game long before anyone marches on a capital. Turn this on and
              that condition is removed: the Axis must then win the way the
              Allies do, by taking capitals — two of Moscow, London and
              Washington. Production still matters, just as what buys the army
              rather than as the finish line.
            </p>
            <label style={{ display: 'block', margin: '4px 10px' }}>
              <input
                type="checkbox"
                checked={!axisEconVictory}
                onChange={(e) => setAxisEconVictory(!e.target.checked)}
              />{' '}
              The Axis cannot win on production — capitals only
            </label>
          </fieldset>
          <fieldset style={{ border: '1px solid #456', borderRadius: 8, marginBottom: 14 }}>
            <legend>Email reminders (optional)</legend>
            <p style={{ fontSize: 13, opacity: 0.8, margin: '4px 8px' }}>
              Get a nudge when it's your turn and the game has been waiting a while.
              One address per human player — leave blank to skip.
            </p>
            {TURN_ORDER.filter((p) => !aiPowers.includes(p)).map((p) => (
              <label key={p} style={{ display: 'block', margin: '4px 10px' }}>
                <span style={{ display: 'inline-block', minWidth: 130 }}>{POWER_NAME[p]}</span>
                <input
                  type="email"
                  placeholder="player@example.com"
                  value={emails[p] ?? ''}
                  onChange={(e) => setEmails({ ...emails, [p]: e.target.value })}
                  style={{ width: 240 }}
                />
              </label>
            ))}
          </fieldset>
          <button disabled={creating} onClick={create}
            style={{ fontSize: 18, padding: '10px 20px', borderRadius: 8, cursor: 'pointer' }}>
            {creating ? 'Creating…' : 'Create a new game'}
          </button>
        </div>
      )}
      {error && <p style={{ color: '#f88' }}>⚠ {error}</p>}
      {result && (() => {
        const humans = TURN_ORDER.filter((p) => !aiPowers.includes(p));
        const first = humans[0] ?? TURN_ORDER[0];
        return (
          <div>
            <h2>Game {result.gameId}</h2>
            <ul>
              {humans.map((p) => (
                <li key={p} style={{ margin: 6 }}>
                  <b>{POWER_NAME[p]}</b>:{' '}
                  <input readOnly value={result.invites[p]} style={{ width: 320 }}
                    onFocus={(e) => e.currentTarget.select()} />
                  <button onClick={() => navigator.clipboard.writeText(result.invites[p])}>copy</button>
                </li>
              ))}
            </ul>
            {aiPowers.length > 0 && (
              <p style={{ fontSize: 13, opacity: 0.8 }}>
                {aiPowers.map((p) => POWER_NAME[p]).join(', ')} {aiPowers.length === 1 ? 'is' : 'are'} played by the AI — no invite needed.
              </p>
            )}
            <a href={result.invites[first].replace(/^https?:\/\/[^/]+/, '')}
              style={{ fontSize: 18 }}>
              Open the board (play as {POWER_NAME[first]}) ▸
            </a>
          </div>
        );
      })()}
    </div>
  );
}
