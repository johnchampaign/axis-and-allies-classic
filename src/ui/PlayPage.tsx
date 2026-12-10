import { useEffect, useMemo, useRef, useState } from 'react';
import { useGame, ChatPanel, UpdateBanner, useIdentity, SignInBar, consumeSeatsFromLocation } from 'digital-boardgame-framework/client';
import type { RankedInfo } from 'digital-boardgame-framework/client';
import type { Action, GameState, LogEntry, Power, Unit } from '../engine/types';
import { TURN_ORDER } from '../engine/types';
import { axisAndAlliesAdapter } from '../engine/adapter';
import { TERRITORIES } from '../engine/data';
import { ActionPanel, tname } from './ActionPanel';
import { AiTurnSummary } from './AiTurnSummary';
import { ArtBoard, ART_BOARD_ASPECT } from './ArtBoard';
import { useArtLoaded } from './artCache';
import { Board, BOARD_ASPECT } from './Board';
import { claimSeat, listMyReports, makeChatClient, makeClient, savedTokens, saveTokens, stripReporterMarker, type MyReport } from './client';
import { HoverPanel } from './HoverPanel';
import { LoadArtModal } from './LoadArtModal';
import { POWER_COLOR, POWER_NAME, UNIT_NAME } from './theme';

declare const __DBF_BUILD_ID__: string;

/** Below this width the board and the control column stack instead of sitting
 *  side by side. The split is 65/35, so on a 375px phone the controls get about
 *  130px — enough to wrap "Super Submarines" one word per line and squeeze the
 *  End-phase button to a sliver — while the world map is handed a thumbnail
 *  roughly 160px across, which is not a board anyone can play on. Live report
 *  30zgj6xkh56dierw was a single character, 卡 ("stuck"/"laggy"), from a Huawei
 *  tablet; there was nothing wrong with the game state behind it, and this is
 *  what the page looked like. 900px keeps every real desktop and landscape
 *  tablet on the two-column layout it was designed for. */
const STACK_BELOW = 900;

function useStacked(): boolean {
  const q = `(max-width: ${STACK_BELOW - 1}px)`;
  const [stacked, setStacked] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const m = window.matchMedia(q);
    const on = () => setStacked(m.matches);
    on(); // the width can change between first render and this effect
    // Both: `change` is the precise one, `resize` is the one that reliably
    // survives a phone rotating or its address bar collapsing.
    m.addEventListener('change', on);
    window.addEventListener('resize', on);
    return () => {
      m.removeEventListener('change', on);
      window.removeEventListener('resize', on);
    };
  }, [q]);
  return stacked;
}

export function PlayPage({ gameId, token: initialToken }: { gameId: string; token: string }) {
  // A hub-lobby link for a player holding several powers carries
  // #seats=power:token,… — add them to this browser's wallet (once, on load).
  useState(() => {
    const seats = consumeSeatsFromLocation();
    if (Object.keys(seats).length) saveTokens(gameId, seats);
    return null;
  });
  const wallet = savedTokens(gameId); // hotseat / multi-power: all tokens this browser holds
  const stacked = useStacked();
  const [token, setToken] = useState(initialToken);
  // Ranked identity (anon or signed-in). Kept in a ref so each move carries it
  // to the server (per-move attribution — robust + race-free).
  const { identity } = useIdentity();
  const idTokRef = useRef<string | undefined>(undefined);
  idTokRef.current = identity?.token;
  const client = useMemo(() => makeClient(gameId, token, () => idTokRef.current), [gameId, token]);
  // Polls every 10 s (useGame's default). The Supabase Realtime push this used
  // to subscribe to went away when the games' database moved to the Linode
  // (2026-12-09); with it gone, waiting on it meant 30 s fallback polls.
  const game = useGame<GameState, Action>(client);
  // Holding several powers: follow whoever must act now (the power whose turn
  // it is, or a defender choosing casualties), so nobody has to switch by hand.
  useEffect(() => {
    const v = game.view;
    if (!v) return;
    const actor = axisAndAlliesAdapter.currentActor(v);
    const t = actor ? wallet[actor] : undefined;
    if (t && t !== token) setToken(t);
  }, [game.view, token]); // eslint-disable-line react-hooks/exhaustive-deps
  // Bind this seat's identity on join (covers a player who never gets a turn).
  useEffect(() => {
    if (identity?.token) void claimSeat(gameId, token, identity.token);
  }, [gameId, token, identity?.token]);
  const chatClient = useMemo(() => makeChatClient(gameId, token), [gameId, token]);
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedUnits, setSelectedUnits] = useState<number[]>([]);
  const artLoaded = useArtLoaded();
  const [artModal, setArtModal] = useState(false);
  const [hovered, setHovered] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [boardStyle, setBoardStyle] = useState<'map' | 'art'>(
    () => (localStorage.getItem('aa-board-style') as 'map' | 'art') ?? 'art',
  );
  const useArt = artLoaded && boardStyle === 'art';

  // Undo availability: peek whenever it becomes (or might still be) our turn.
  const [canUndo, setCanUndo] = useState(false);
  useEffect(() => {
    if (!game.yourTurn) { setCanUndo(false); return; }
    let cancelled = false;
    client.peekUndo().then((v) => { if (!cancelled) setCanUndo(v); }).catch(() => { /* ignore */ });
    return () => { cancelled = true; };
  }, [client, game.turn, game.yourTurn]);

  // Weapons-development roll result: pop an info dialog once when you make your
  // tech attempt (live report: the dice/breakthrough only showed in the log).
  const [techResult, setTechResult] = useState<string | null>(null);
  const techShownTurn = useRef(-1);
  useEffect(() => {
    const v = game.view;
    const me = game.you;
    if (!v || !me || !v.techRolledThisTurn || v.current !== me) return;
    if (techShownTurn.current === v.globalTurn) return;
    const msg = parseTechRoll(v.log, me);
    if (msg) { setTechResult(msg); techShownTurn.current = v.globalTurn; }
  }, [game.view, game.you]);

  const view = game.view;
  if (game.error && !view) return <Center>Failed to load: {String(game.error)}</Center>;
  if (!view) return <Center>Loading…</Center>;
  const you = (game.you ?? 'russia') as Power;

  const clickTerritory = (tid: string) => {
    setSelected(tid === selected ? null : tid);
    setSelectedUnits([]);
  };
  const onUndo = async (steps = 1) => {
    try {
      const { canUndo: more } = await client.undo(steps);
      setCanUndo(more);
      await game.refresh();
      setSelected(null);
      setSelectedUnits([]);
    } catch { /* nothing to undo (raced with the opponent/AI) */ }
  };
  const myUnits: Unit[] = selected
    ? view.territories[selected].units.filter((u) => u.owner === you)
    : [];

  return (
    <div>
    <div style={{ padding: '0 12px' }}>
      <SignInBar leaderboardHref="https://games-hub-5vo.pages.dev/leaderboard?game=axis-and-allies" />
    </div>
    <div style={{
      display: 'flex', flexDirection: stacked ? 'column' : 'row',
      gap: 12, padding: 12, alignItems: 'flex-start',
    }}>
      <UpdateBanner currentBuild={__DBF_BUILD_ID__} />
      <div style={{ flex: stacked ? '0 0 auto' : '1 1 65%', width: stacked ? '100%' : undefined, minWidth: 0 }}>
        <Header view={view} you={you} wallet={wallet} token={token} setToken={setToken} />
        <div style={{ overflow: zoom > 1 ? 'auto' : 'hidden', maxHeight: '78vh', borderRadius: 8 }}>
          {/* At 1× the whole board must be on screen: with the map as wide as
              its column, a wide-but-short window made it taller than the 78vh
              frame and the frame (which does not scroll at 1×) cut the bottom
              off — a player missed a Japanese fleet rounding South America
              (report hblp8bi8iy4ib2yv). Cap the width so the height fits. */}
          <div style={{
            width: `${zoom * 100}%`,
            ...(zoom === 1
              ? { maxWidth: `calc(78vh * ${useArt ? ART_BOARD_ASPECT : BOARD_ASPECT})`, margin: '0 auto' }
              : {}),
          }}>
            {useArt ? (
              <ArtBoard state={view} selected={selected} onClickTerritory={clickTerritory} onHoverTerritory={setHovered} />
            ) : (
              <Board
                state={view}
                selected={selected}
                highlights={new Set<string>()}
                onClickTerritory={clickTerritory}
                onHoverTerritory={setHovered}
              />
            )}
          </div>
        </div>
        <div style={{ fontSize: 13, marginTop: 4 }}>
          <span style={{ marginRight: 8 }}>
            zoom{' '}
            {[1, 1.5, 2, 3].map((z) => (
              <button key={z}
                style={{
                  background: zoom === z ? '#3d5166' : 'none', color: '#8ab',
                  border: '1px solid #345', borderRadius: 4, margin: 1, cursor: 'pointer',
                }}
                onClick={() => setZoom(z)}>
                {z}×
              </button>
            ))}
          </span>
          {artLoaded ? (
            // A bordered pill (not a bare text link) so the map-style toggle is
            // actually findable — a player reported hunting for minutes to switch
            // between the simple map and the classic art.
            <button style={{
                background: '#3d5166', color: '#cfe3f5', border: '1px solid #567',
                borderRadius: 4, padding: '2px 8px', margin: '0 6px', cursor: 'pointer',
              }}
              onClick={() => {
                const next = boardStyle === 'art' ? 'map' : 'art';
                setBoardStyle(next);
                localStorage.setItem('aa-board-style', next);
              }}>
              Switch to {boardStyle === 'art' ? 'simple map' : 'classic art'}
            </button>
          ) : (
            <button style={{ background: 'none', color: '#8ab', border: 'none', cursor: 'pointer' }}
              onClick={() => setArtModal(true)}>
              Load classic board art (from your VASSAL module)…
            </button>
          )}
          {artLoaded && (
            <button style={{ background: 'none', color: '#8ab', border: 'none', cursor: 'pointer' }}
              onClick={() => setArtModal(true)}>
              art settings
            </button>
          )}
        </div>
        {artModal && <LoadArtModal onClose={() => setArtModal(false)} />}
        {techResult && (
          <Modal onClose={() => setTechResult(null)}>
            <h3 style={{ marginTop: 0 }}>Weapons development 🎲</h3>
            <p style={{ fontSize: 14 }}>{techResult}</p>
            <div style={{ textAlign: 'right' }}>
              <button style={{ padding: '8px 14px', cursor: 'pointer' }} onClick={() => setTechResult(null)}>OK</button>
            </div>
          </Modal>
        )}
        <AiTurnSummary gameId={gameId} view={view} />
        <GameOverDialog gameId={gameId} view={view} you={you} client={client} ranked={game.ranked} />
        {selected && (
          <UnitPicker
            view={view}
            you={you}
            selected={selected}
            selectedUnits={selectedUnits}
            setSelectedUnits={setSelectedUnits}
          />
        )}
        <Log view={view} />
      </div>
      <div style={{
        flex: stacked ? '0 0 auto' : '1 1 35%',
        width: stacked ? '100%' : undefined,
        maxWidth: stacked ? 'none' : 460, minWidth: 0,
      }}>
        <ActionPanel
          view={view}
          you={you}
          yourTurn={game.yourTurn}
          legal={game.legalActions}
          submit={game.submit}
          selected={selected}
          selectedUnits={selectedUnits}
          clearSelection={() => { setSelectedUnits([]); }}
          canUndo={canUndo}
          onUndo={onUndo}
          listUndo={client.listUndo}
        />
        <ReportsWidget reportBug={game.reportBug} />
        <div style={{ marginTop: 10 }}>
          <ChatPanel client={chatClient} you={you} seatLabel={(s) => POWER_NAME[s as Power] ?? s} />
        </div>
        <HoverPanel state={view} tid={hovered ?? selected} artActive={useArt} />
      </div>
    </div>
    </div>
  );
}

/** End-of-game dialog: result + optional log upload (logs feed AI tuning). */
function GameOverDialog({
  gameId, view, you, client, ranked,
}: {
  gameId: string; view: GameState; you: Power;
  client: ReturnType<typeof makeClient>;
  ranked: RankedInfo | null;
}) {
  const dismissKey = `aa-gameover-seen:${gameId}`;
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(dismissKey) === '1');
  const [uploaded, setUploaded] = useState<'no' | 'busy' | 'done' | 'failed'>('no');
  if (view.phase !== 'gameOver' || !view.winner || dismissed) return null;
  const youWon = SIDE_OF_UI[you] === view.winner;
  const close = () => { localStorage.setItem(dismissKey, '1'); setDismissed(true); };
  const upload = async () => {
    setUploaded('busy');
    try {
      // the server stores a full state snapshot (including the complete game log)
      // with every report, so a small message is all the client needs to send
      await client.report({
        message: `GAME COMPLETE — ${view.winReason}. Uploaded by ${you} for AI tuning. ` +
          `(rounds: ${view.round}, ai seats: ${(view.ai ?? []).join('/') || 'none'})`,
        severity: 'feedback',
        category: 'axis-allies-gamelog',
      });
      setUploaded('done');
    } catch {
      setUploaded('failed');
    }
  };
  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,.6)', zIndex: 70,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
    }}>
      <div style={{
        background: '#26323f', borderRadius: 10, padding: 22, maxWidth: 440, color: '#e8e4d8',
        textAlign: 'center', maxHeight: '85vh', overflowY: 'auto',
      }}>
        <h2 style={{ marginTop: 0 }}>{youWon ? '🎉 Victory!' : 'Defeat'}</h2>
        <p>
          The <b>{view.winner === 'axis' ? 'Axis' : 'Allies'}</b> win — {view.winReason}.
          {youWon ? ' Well played!' : ' Better luck next time.'}
        </p>
        {ranked && (
          <p style={{ fontSize: 13, color: ranked.recorded ? '#9f9' : '#caa' }}>
            {ranked.recorded
              ? '✓ Recorded to the leaderboard.'
              : ranked.reason === 'one-player'
                ? 'Not ranked — both seats were the same player (you need two different people/identities).'
                : ranked.reason === 'no-identities'
                  ? 'Not ranked — no identities were attached to the seats.'
                  : "Not ranked — couldn't reach the leaderboard."}
          </p>
        )}
        <p style={{ fontSize: 13, opacity: 0.85 }}>
          Uploading the game log helps improve the AI opponent — it shows us which
          strategies beat it (or how it beat you). The log contains only game moves,
          nothing personal.
        </p>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
          {uploaded === 'done' ? (
            <span style={{ color: '#9f9', alignSelf: 'center' }}>✓ Log uploaded — thank you!</span>
          ) : (
            <button style={{ padding: '8px 14px', cursor: 'pointer' }} disabled={uploaded === 'busy'} onClick={upload}>
              {uploaded === 'busy' ? 'Uploading…' : uploaded === 'failed' ? 'Upload failed — retry?' : 'Upload game log'}
            </button>
          )}
          <button style={{ padding: '8px 14px', cursor: 'pointer' }} onClick={close}>Close</button>
        </div>
      </div>
    </div>
  );
}
const SIDE_OF_UI: Record<Power, 'axis' | 'allies'> = {
  russia: 'allies', germany: 'axis', uk: 'allies', japan: 'axis', usa: 'allies',
};

/** Grouped unit selection: one row per (your) unit type with a count stepper
 * and none/all shortcuts — no more clicking 8 infantry checkboxes. */
function UnitPicker({
  view, you, selected, selectedUnits, setSelectedUnits,
}: {
  view: GameState; you: Power; selected: string;
  selectedUnits: number[]; setSelectedUnits: (ids: number[]) => void;
}) {
  const units = view.territories[selected].units;
  // An industrial complex can never move (spec §4.1 — the engine refuses it), so
  // it does not belong among the steppers. Live report p1xncpi2kwtw50rt item 17:
  // "disable the selection on factory (as it's immovable anyhow and I keep
  // accidently selecting it)" — ticking one produced a selection the Move button
  // then silently refused. It still SHOWS below, greyed, because you want to see
  // that the territory has one; it just cannot be picked.
  const mine = units.filter((u) => u.owner === you && u.type !== 'factory');
  const myImmovable = units.filter((u) => u.owner === you && u.type === 'factory');
  // transports (and carriers) split into separate rows by cargo state, so a
  // loaded transport can be moved while its empty sister stays behind
  const groupKey = (u: Unit) =>
    (u.type === 'transport' || u.type === 'carrier') && u.cargo.length > 0
      ? `${u.type}|${u.cargo.length}`
      : u.type;
  const groups = new Map<string, Unit[]>();
  for (const u of mine) {
    const k = groupKey(u);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(u);
  }
  // units that haven't moved yet first, so steppers pick movable ones
  for (const list of groups.values()) {
    list.sort((a, b) => Number(!!a.movedPhase || !!a.fought) - Number(!!b.movedPhase || !!b.fought));
  }
  const others = units.filter((u) => u.owner !== you);
  const otherCounts = new Map<string, number>();
  for (const u of others) {
    const k = `${u.owner}:${u.type}`;
    otherCounts.set(k, (otherCounts.get(k) ?? 0) + 1);
  }
  const setCount = (key: string, n: number) => {
    const ids = groups.get(key)!.map((u) => u.id);
    const keepOthers = selectedUnits.filter((id) => !ids.includes(id));
    setSelectedUnits([...keepOthers, ...ids.slice(0, n)]);
  };
  const sBtn: React.CSSProperties = {
    background: '#3d5166', color: '#e8e4d8', border: '1px solid #557', borderRadius: 5,
    padding: '2px 9px', margin: '0 2px', cursor: 'pointer',
  };
  return (
    <div style={{ background: '#26323f', borderRadius: 8, padding: 10, marginTop: 8 }}>
      <b>{tname(selected)}</b>
      {view.territories[selected].owner && ` — ${POWER_NAME[view.territories[selected].owner!]}`}
      {units.length === 0 && <div style={{ opacity: 0.6 }}>empty</div>}
      {/* Live report p1xncpi2kwtw50rt item 18: "a tick box for select ALL units
          in the territory". Per-type "all" existed; clearing a whole stack still
          took one click per type. Only worth showing when there is more than one
          type to sweep. */}
      {groups.size > 1 && (
        <div style={{ margin: '4px 0 6px' }}>
          <button style={sBtn} onClick={() => setSelectedUnits([
            ...selectedUnits.filter((id) => !mine.some((u) => u.id === id)),
            ...mine.map((u) => u.id),
          ])}>select all</button>
          <button style={sBtn} onClick={() => setSelectedUnits(
            selectedUnits.filter((id) => !mine.some((u) => u.id === id)),
          )}>select none</button>
        </div>
      )}
      {[...groups.entries()].map(([key, list]) => {
        const type = key.split('|')[0];
        const perCargo = Number(key.split('|')[1] ?? 0);
        const picked = list.filter((u) => selectedUnits.includes(u.id)).length;
        return (
          <div key={key} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, margin: '4px 0' }}>
            <span style={{ minWidth: 150, flex: '1 1 auto' }}>
              <span style={{ color: POWER_COLOR[you] }}>■</span> {UNIT_NAME[type]} ×{list.length}
              {perCargo > 0 ? ` (${perCargo} aboard)` : (type === 'transport' ? ' (empty)' : '')}
            </span>
            <span style={{ display: 'flex', alignItems: 'center', gap: 6, flex: '0 0 auto' }}>
              <button style={sBtn} onClick={() => setCount(key, 0)}>none</button>
              <button style={sBtn} onClick={() => setCount(key, Math.max(0, picked - 1))}>−</button>
              <b style={{ minWidth: 22, textAlign: 'center' }}>{picked}</b>
              <button style={sBtn} onClick={() => setCount(key, Math.min(list.length, picked + 1))}>+</button>
              <button style={sBtn} onClick={() => setCount(key, list.length)}>all</button>
            </span>
          </div>
        );
      })}
      {myImmovable.length > 0 && (
        <div style={{ opacity: 0.6, margin: '2px 0' }}>
          <span style={{ color: POWER_COLOR[you] }}>■</span> {UNIT_NAME.factory}
          {myImmovable.length > 1 ? ` ×${myImmovable.length}` : ''} (cannot move)
        </div>
      )}
      {[...otherCounts.entries()].map(([k, n]) => {
        const [owner, type] = k.split(':') as [Power, string];
        return (
          <div key={k} style={{ opacity: 0.6, margin: '2px 0' }}>
            <span style={{ color: POWER_COLOR[owner] }}>■</span> {POWER_NAME[owner]} {UNIT_NAME[type]} ×{n}
          </div>
        );
      })}
    </div>
  );
}

// Combined Germany + Japan production level, the figure the Axis economic
// victory checks at the end of each round (engine turn.ts, spec §11.2).
function axisIncome(view: GameState): number {
  let sum = 0;
  for (const [t, ts] of Object.entries(view.territories)) {
    if (ts.owner === 'germany' || ts.owner === 'japan') sum += TERRITORIES[t]?.ipc ?? 0;
  }
  return sum;
}

// The same figure for the Allies. Only meaningful when the game was created with
// the Allied economic-victory house rule (state.alliedEconWin); the standard
// game gives the Allies no economic condition at all, so the counter is hidden.
function alliedIncome(view: GameState): number {
  let sum = 0;
  for (const [t, ts] of Object.entries(view.territories)) {
    if (ts.owner === 'russia' || ts.owner === 'uk' || ts.owner === 'usa') {
      sum += TERRITORIES[t]?.ipc ?? 0;
    }
  }
  return sum;
}

function Header({
  view, you, wallet, token, setToken,
}: {
  view: GameState; you: Power; wallet: Record<string, string>; token: string;
  setToken: (t: string) => void;
}) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginBottom: 8 }}>
      {TURN_ORDER.map((p) => (
        <span key={p} style={{
          padding: '4px 8px', borderRadius: 6,
          background: view.current === p ? POWER_COLOR[p] : '#26323f',
          outline: you === p ? '2px solid #fff' : 'none',
        }}>
          {POWER_NAME[p]} {view.ipcs[p]}
        </span>
      ))}
      <span style={{ padding: '4px 8px', borderRadius: 6, background: '#e8e4d8', color: '#111' }}>
        <b>Round {view.round + 1}</b> · {view.phase}
      </span>
      {/* With the house rule on there is no 84 line to count towards, so the
          badge must stop promising one — showing "Axis income 71/84" when 84
          wins nothing would be worse than showing no badge at all. */}
      {(view.axisEconVictory ?? true) ? (
        <span title="Axis win on economics if Germany + Japan's combined income is 84 or more at the end of a round"
          style={{ padding: '4px 8px', borderRadius: 6, background: '#26323f', color: axisIncome(view) >= 84 ? '#f88' : undefined }}>
          Axis income {axisIncome(view)}/84
        </span>
      ) : (
        <span title="House rule: the Axis economic victory is switched off in this game — the Axis must take two Allied capitals to win. Income still buys their army."
          style={{ padding: '4px 8px', borderRadius: 6, background: '#26323f' }}>
          Axis income {axisIncome(view)} · no economic win
        </span>
      )}
      {view.alliedEconWin != null && (
        <span title={`House rule: the Allies win on economics if Russia + UK + USA's combined income is ${view.alliedEconWin} or more at the end of a round`}
          style={{ padding: '4px 8px', borderRadius: 6, background: '#26323f', color: alliedIncome(view) >= view.alliedEconWin ? '#8f8' : undefined }}>
          Allied income {alliedIncome(view)}/{view.alliedEconWin}
        </span>
      )}
      {view.heavyBombersBestOfTwo && (
        <span title="House rule: a Heavy Bomber rolls two dice and keeps the best one, so it hits often but never scores more than one hit"
          style={{ padding: '4px 8px', borderRadius: 6, background: '#26323f' }}>
          Heavy Bombers: best of 2
        </span>
      )}
      {Object.keys(wallet).length > 1 && (
        <select value={token} onChange={(e) => setToken(e.target.value)}>
          {Object.entries(wallet).map(([p, t]) => (
            <option key={p} value={t}>play as {POWER_NAME[p as Power] ?? p}</option>
          ))}
        </select>
      )}
    </div>
  );
}

function Log({ view }: { view: GameState }) {
  return (
    <details style={{ marginTop: 8 }}>
      <summary>Game log ({view.log.length})</summary>
      <div style={{ maxHeight: 200, overflow: 'auto', fontSize: 13, background: '#16202a', padding: 8, borderRadius: 6 }}>
        {view.log.slice().reverse().map((l) => <div key={l.seq}>{l.msg ?? l.kind}</div>)}
      </div>
    </details>
  );
}

/** Report a problem + see replies. Reports are stored server-side and triaged
 * out of band; when a report you filed is resolved, the reply surfaces here as
 * a modal (and stays in the "My reports" list). Reporter identity is a
 * per-browser marker — see client.ts. */
const SEEN_REPLIES_KEY = 'aa-seen-report-replies';
function loadSeen(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(SEEN_REPLIES_KEY) ?? '[]')); }
  catch { return new Set(); }
}
function markSeen(ids: string[]): void {
  const all = loadSeen();
  for (const id of ids) all.add(id);
  localStorage.setItem(SEEN_REPLIES_KEY, JSON.stringify([...all]));
}

function ReportsWidget({ reportBug }: { reportBug: (msg: string, severity?: 'bug' | 'rules-question' | 'feedback') => Promise<string> }) {
  const [mode, setMode] = useState<'closed' | 'send' | 'list'>('closed');
  const [msg, setMsg] = useState('');
  const [sending, setSending] = useState(false);
  const [reports, setReports] = useState<MyReport[] | null>(null);
  const [reply, setReply] = useState<MyReport | null>(null); // unseen resolution to surface

  const refresh = () =>
    listMyReports().then(setReports).catch(() => { /* offline / endpoint down: stay quiet */ });

  // On mount, pull this browser's reports and pop a modal for the first reply
  // we haven't shown yet. Only runs if this browser has ever filed a report.
  useEffect(() => {
    if (!localStorage.getItem('aa-reporter-id')) return;
    listMyReports().then((rows) => {
      setReports(rows);
      const seen = loadSeen();
      const fresh = rows.find((r) => r.resolution && !seen.has(r.reportId));
      if (fresh) setReply(fresh);
    }).catch(() => { /* ignore */ });
  }, []);

  const send = async () => {
    if (!msg.trim() || sending) return;
    setSending(true);
    try {
      await reportBug(msg.trim(), 'bug');
      setMsg('');
      setMode('closed');
      await refresh();
    } finally {
      setSending(false);
    }
  };

  const dismissReply = () => {
    if (reply) markSeen([reply.reportId]);
    setReply(null);
  };

  const repliedCount = (reports ?? []).filter((r) => r.resolution).length;
  const link: React.CSSProperties = { background: 'none', color: '#8ab', border: 'none', cursor: 'pointer' };

  return (
    <>
      {mode === 'closed' && (
        <div style={{ marginTop: 8 }}>
          <button style={link} onClick={() => setMode('send')}>Report a problem…</button>
          <button style={{ ...link, marginLeft: 12 }} onClick={() => { setMode('list'); refresh(); }}>
            My reports{repliedCount > 0 ? ` (${repliedCount} replied)` : ''}
          </button>
        </div>
      )}

      {mode === 'send' && (
        <Modal onClose={() => { setMsg(''); setMode('closed'); }}>
          <h3 style={{ marginTop: 0 }}>Report a problem</h3>
          <textarea value={msg} onChange={(e) => setMsg(e.target.value)} rows={10}
            style={{ width: '100%', boxSizing: 'border-box', minHeight: 160, resize: 'vertical', fontFamily: 'inherit', fontSize: 14 }}
            placeholder="What went wrong?" autoFocus />
          <div style={{ textAlign: 'right', marginTop: 10 }}>
            <button onClick={() => { setMsg(''); setMode('closed'); }}>Cancel</button>
            <button disabled={sending} onClick={send} style={{ marginLeft: 8 }}>{sending ? 'Sending…' : 'Send'}</button>
          </div>
          <div style={{ fontSize: 12, opacity: 0.7, marginTop: 6 }}>
            We read every report. Check “My reports” later to see our reply.
          </div>
        </Modal>
      )}

      {mode === 'list' && (
        <Modal onClose={() => setMode('closed')}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <b>My reports</b>
            <button style={link} onClick={() => setMode('closed')}>close</button>
          </div>
          {reports === null && <div style={{ opacity: 0.6 }}>Loading…</div>}
          {reports !== null && reports.length === 0 && (
            <div style={{ opacity: 0.6 }}>You haven’t filed any reports yet.</div>
          )}
          {(reports ?? []).map((r) => (
            <div key={r.reportId} style={{ borderTop: '1px solid #34465a', padding: '8px 0' }}>
              <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{stripReporterMarker(r.message)}</div>
              {r.resolution ? (
                <div style={{ marginTop: 6, background: '#1d2a36', borderLeft: '3px solid #5a8', borderRadius: 4, padding: '6px 8px' }}>
                  <div style={{ fontSize: 11, color: '#7c9', marginBottom: 2 }}>Reply from the team</div>
                  <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{r.resolution.note}</div>
                </div>
              ) : (
                <div style={{ fontSize: 12, opacity: 0.6, marginTop: 4 }}>⏳ Pending — we haven’t replied yet.</div>
              )}
            </div>
          ))}
        </Modal>
      )}

      {reply && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,.6)', zIndex: 70,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          {/* Live report iu1jc8rp9e1uuwui: "With your last two, very long answers
              I had trouble to find the button to close that answer window... I
              was not able to scroll there... had to do 'blind' trial and error
              with the 'tab'-button". This box had no height limit and no
              scrolling, so a long reply simply grew past the bottom of the
              screen and took the only way out with it — the backdrop has no
              click-to-close either. Now the box is capped, the text scrolls,
              and the button lives in a fixed footer OUTSIDE the scroll area, so
              no length of reply can ever put it out of reach. */}
          <div style={{
            background: '#26323f', borderRadius: 10, width: 460, maxWidth: '90vw',
            maxHeight: '85vh', display: 'flex', flexDirection: 'column', color: '#e8e4d8',
          }}>
            <div style={{ overflowY: 'auto', padding: '22px 22px 0' }}>
              <h3 style={{ marginTop: 0 }}>We replied to your report 📨</h3>
              <div style={{ fontSize: 13, opacity: 0.75, marginBottom: 8, whiteSpace: 'pre-wrap' }}>
                You reported: “{stripReporterMarker(reply.message)}”
              </div>
              {/* pre-wrap: replies are written in paragraphs, and without this
                  every newline collapsed into a space and arrived as one slab. */}
              <div style={{
                background: '#1d2a36', borderLeft: '3px solid #5a8', borderRadius: 4,
                padding: '10px 12px', whiteSpace: 'pre-wrap',
              }}>
                {reply.resolution?.note}
              </div>
            </div>
            <div style={{
              flex: '0 0 auto', textAlign: 'right', padding: '12px 22px 18px',
              borderTop: '1px solid #34465a',
            }}>
              <button style={{ padding: '8px 14px', cursor: 'pointer' }} onClick={dismissReply}>Thanks!</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function Center({ children }: { children: React.ReactNode }) {
  return <div style={{ padding: '4rem', textAlign: 'center' }}>{children}</div>;
}

/** Summarize this turn's weapons-development roll from the structured log, for
 *  the info dialog: the dice rolled and any breakthroughs developed. */
function parseTechRoll(log: LogEntry[], you: string): string | null {
  let i = -1;
  for (let k = log.length - 1; k >= 0; k--) {
    if (log[k].kind === 'tech.roll' && log[k].side === you) { i = k; break; }
  }
  if (i < 0) return null;
  const rolls = ((log[i].payload as { rolls?: number[] })?.rolls ?? []).join(', ');
  const pretty = (t: string) => t.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
  const devs: string[] = [];
  for (let k = i + 1; k < log.length; k++) {
    if (log[k].kind !== 'tech.developed' || log[k].side !== you) break;
    devs.push(pretty((log[k].payload as { tech: string }).tech));
  }
  return devs.length
    ? `You rolled [${rolls}] — breakthrough! Developed: ${devs.join(', ')}. (Each 6 is a breakthrough.)`
    : `You rolled [${rolls}] — no breakthrough this time (you need a 6).`;
}

/** Centered modal overlay — matches the reply popup and sibling projects, so
 * "Report a problem" / "My reports" open as dialogs rather than inline panels. */
function Modal({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,.6)', zIndex: 70,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        // 680 rather than 460: this modal carries the problem-report form, the
        // message thread and the "my reports" list, and at 460 all three were a
        // narrow column you scrolled a lot. Live report p1xncpi2kwtw50rt item 19:
        // "Make the problem report and message windows bigger". Still capped at
        // 90vw, so a phone is unaffected.
        style={{ background: '#26323f', borderRadius: 10, padding: 22, width: 680, maxWidth: '90vw', maxHeight: '85vh', overflowY: 'auto', color: '#e8e4d8' }}
      >
        {children}
      </div>
    </div>
  );
}
