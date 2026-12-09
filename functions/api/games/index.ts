// POST /api/games — create a game. Body (all optional):
//   { emails?: Partial<Record<Power, string>>, seed?: number }
// Returns { gameId, invites: Record<Power, url> }. Seats are the five powers;
// a human controlling several powers simply holds several invite tokens
// (hotseat = one browser holding all five — Phase 0 decision 2).
import { createGame } from '../../../src/engine/setup';
import { TURN_ORDER, type Power } from '../../../src/engine/types';
import { advanceAI } from '../../_lib/ai';
import { fail, json, makeServer, makeStore, type Env } from '../../_lib/gameServer';

interface CreateBody {
  emails?: Partial<Record<Power, string>>;
  seed?: number;
  /** Non-rated AI seats, driven by advanceAI. Despite the name this is NOT a
   *  weaker opponent: advanceAI plays these seats with the same `chooseAction`
   *  heuristic as the rated ones, falling back to a random legal action only if
   *  the heuristic returns nothing. The difference from `ai` below is rating and
   *  house rules, not strength. */
  aiPowers?: Power[];
  /** Framework server-driven AI seats (>=0.37): power → difficulty key. These
   *  powers become rated leaderboard opponents (`ai:axis-and-allies:<key>`); the
   *  GameServer drives them on create/submit. Preferred over aiPowers. */
  ai?: Partial<Record<Power, string>>;
  /** HOUSE RULE (live report banrukm6f4fe129o): the Allies also win on economics
   *  at this combined production. Omit or null for the standard game. Rejected
   *  for rated vs-AI games — see the guard in the handler. */
  alliedEconWin?: number | null;
  /** HOUSE RULE (live reports 43ybach57afjh7ff, vyha1uq5azhz9ay6): a heavy
   *  bomber rolls two dice and keeps the best instead of three that all hit.
   *  Omit or false for the standard game. Rejected for rated vs-AI games. */
  heavyBombersBestOfTwo?: boolean;
  /** HOUSE RULE (live report xlrrvwa1v71n09h6): false switches OFF the standard
   *  Axis economic victory, leaving the Axis the two-capital win. Omit or true
   *  for the standard game. Rejected for rated vs-AI games. */
  axisEconVictory?: boolean;
}

// Bounds for the Allied economic-victory house rule. The Allies OPEN on 90 of
// the 147 income on the board, so anything at or below that ends the game at the
// end of round one from the starting position; 100 is the lowest figure that
// still asks them to take something first. 147 is the whole board — past that the
// rule could never fire.
const ALLIED_ECON_MIN = 100;
const ALLIED_ECON_MAX = 147;

// Framework server-driven AI difficulty keys (rated). EVERY key ever shipped
// stays accepted. 'standard@16' is what the current Lobby sends; the older ones
// are what a browser running cached JS still sends (iOS Safari caches
// indefinitely). Dropping a retired key would silently create those games with
// no AI seats at all — so this list only ever grows.
const AI_KEYS = new Set(['standard', 'standard@2', 'standard@3', 'standard@4', 'standard@5', 'standard@6', 'standard@7', 'standard@8', 'standard@9', 'standard@10', 'standard@11', 'standard@12', 'standard@13', 'standard@14', 'standard@15', 'standard@16']);

/** Which seats the AI plays, split by how they are driven.
 *
 *  `all` is what goes into `state.ai`, which is the human-vs-AI turn separator
 *  read by the end-of-game log upload, the AI turn summary panel, the
 *  opening-book miner and the triage scripts. Framework-identity seats used to
 *  be left out of it, so every rated game against the AI recorded itself as
 *  having no AI seats at all: the uploaded tuning corpus could not be split
 *  into vs-AI and vs-human, and the miner read the AI's own moves as human
 *  openings. Live report 5tfufya73b6mzc93 is the giveaway — it complains about
 *  Allied AI play in a game whose own record says `ai seats: none`.
 *
 *  Listing a framework seat in `state.ai` is inert for play: advanceAI unions
 *  `state.ai` with the `ai:`-identity seats and drives every seat through the
 *  same chooseAction path, so naming a seat here changes no decision. */
export function resolveAiSeats(body: Pick<CreateBody, 'ai' | 'aiPowers'>): {
  fwAi: Partial<Record<Power, string>>; legacyAi: Power[]; all: Power[];
} {
  const fwAi = Object.fromEntries(
    Object.entries(body.ai ?? {})
      .filter(([p, d]) => TURN_ORDER.includes(p as Power) && AI_KEYS.has(d as string)),
  ) as Partial<Record<Power, string>>;
  const fwAiPowers = Object.keys(fwAi) as Power[];

  // Legacy in-memory AI seats (NOT also framework-driven — that would
  // double-drive the same power).
  const legacyAi = (body.aiPowers ?? []).filter(
    (p): p is Power => TURN_ORDER.includes(p) && !fwAiPowers.includes(p),
  );

  return { fwAi, legacyAi, all: [...new Set<Power>([...fwAiPowers, ...legacyAi])] };
}

export const onRequestPost: PagesFunction<Env> = async (ctx) => {
  try {
    const { request, env, waitUntil } = ctx;
    const body = (await request.json().catch(() => ({}))) as CreateBody;
    const server = makeServer(request, env);
    // seed from Web Crypto so games differ; determinism matters per-game, not across games
    const seed = Number.isInteger(body.seed)
      ? (body.seed as number) >>> 0
      : crypto.getRandomValues(new Uint32Array(1))[0];

    const { fwAi, all: allAiList } = resolveAiSeats(body);
    const fwAiPowers = Object.keys(fwAi) as Power[];
    const allAi = new Set(allAiList);
    if (allAi.size >= TURN_ORDER.length) {
      // an all-AI game has no one to finish it and can grow without bound
      return json({ error: 'at least one power must be human' }, 400);
    }

    // The house rule changes the win conditions, so it must not touch the rated
    // vs-AI ladder: every `ai:axis-and-allies:standard@N` rating, and all of the
    // AI tuning behind it, assumes the standard asymmetric conditions.
    let alliedEconWin: number | null = null;
    if (body.alliedEconWin != null) {
      if (fwAiPowers.length > 0) {
        return json({ error: 'the Allied economic victory house rule is not available in rated games vs the AI' }, 400);
      }
      const v = body.alliedEconWin;
      if (!Number.isInteger(v) || v < ALLIED_ECON_MIN || v > ALLIED_ECON_MAX) {
        return json({ error: `alliedEconWin must be a whole number from ${ALLIED_ECON_MIN} to ${ALLIED_ECON_MAX}` }, 400);
      }
      alliedEconWin = v;
    }

    // Same reasoning as above: this one changes the combat odds rather than the
    // win conditions, and the ladder's AI is tuned against the standard ones.
    const heavyBombersBestOfTwo = body.heavyBombersBestOfTwo === true;
    if (heavyBombersBestOfTwo && fwAiPowers.length > 0) {
      return json({ error: 'the heavy bomber house rule is not available in rated games vs the AI' }, 400);
    }

    // Third house rule, same reasoning as the two above: switching off the Axis
    // economic line changes which victory conditions exist at all, so the rated
    // ladder must not see it. Only an explicit `false` turns it off — anything
    // else, including the field being absent, is the standard game.
    const axisEconVictory = body.axisEconVictory !== false;
    if (!axisEconVictory && fwAiPowers.length > 0) {
      return json({ error: 'turning off the Axis economic victory is not available in rated games vs the AI' }, 400);
    }

    const result = await server.createGame({
      // state.ai records EVERY AI seat (see resolveAiSeats); framework-driven
      // powers are ALSO marked via meta.identities by createGame below.
      initialState: createGame(seed, allAiList, { alliedEconWin, heavyBombersBestOfTwo, axisEconVictory }),
      players: TURN_ORDER,
      emails: body.emails,
      ...(fwAiPowers.length ? { ai: fwAi } : {}),
    });
    // Any AI seat that moves first (legacy OR framework-identity) — start playing
    // it in the background; the first client poll picks up and continues from
    // wherever the bounded slice ended. We no longer register aiControllers, so
    // createGame does not drive AI itself — advanceAI is the sole driver.
    if (allAi.size > 0) {
      waitUntil(advanceAI(makeStore(env), env, result.gameId).catch(() => {}));
    }
    return json(result, 201);
  } catch (e) {
    return fail(e);
  }
};
