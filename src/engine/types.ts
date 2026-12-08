// Core state & action types. Pure data — everything JSON-serializable.
// Rules citations refer to docs/rules-spec.md (which cites rulebook pages).
// (GameLogEntry is a plain-data framework type; the adapter remains the only
// importer of *behavioral* framework types.)
import type { GameLogEntry } from 'digital-boardgame-framework';

/** Structured game-log entry (framework log-format v2). See docs/log-events.md. */
export type LogEntry = GameLogEntry<Power>;

export type Power = 'russia' | 'germany' | 'uk' | 'japan' | 'usa';
export type Side = 'axis' | 'allies';

export const TURN_ORDER: Power[] = ['russia', 'germany', 'uk', 'japan', 'usa'];
export const SIDE_OF: Record<Power, Side> = {
  russia: 'allies', germany: 'axis', uk: 'allies', japan: 'axis', usa: 'allies',
};
// Capitals, spec §6.7
export const CAPITAL_OF: Record<Power, string> = {
  russia: 'russia', germany: 'germany', uk: 'united-kingdom', japan: 'japan', usa: 'east-us',
};

export type UnitType =
  | 'infantry' | 'armor' | 'fighter' | 'bomber' | 'transport'
  | 'submarine' | 'carrier' | 'battleship' | 'aaGun' | 'factory';

export type Tech =
  | 'jetPower' | 'rockets' | 'superSubs' | 'longRangeAircraft'
  | 'industrialTechnology' | 'heavyBombers';
// Tech selection die, spec §8
export const TECH_BY_ROLL: Tech[] = [
  'jetPower', 'rockets', 'superSubs', 'longRangeAircraft', 'industrialTechnology', 'heavyBombers',
];

export interface Unit {
  id: number;
  type: UnitType;
  owner: Power;
  /** Spaces moved this owner-turn. For air this budget spans combat + noncombat (spec §4.3). */
  movesUsed: number;
  /** Non-air units may move in only one of the two movement phases. */
  movedPhase?: 'combatMove' | 'noncombat';
  /** Transport cargo / fighters being carried by this carrier during its move. */
  cargo: number[];
  /** Joined a battle (or SBR) this turn; air must fly out and land in noncombat. */
  fought?: boolean;
  /** Land unit arrived by transport this combat move — no retreat (spec §5.4). */
  amphibious?: boolean;
  /** Bomber flying a strategic bombing raid this turn (spec §7). */
  sbr?: boolean;
  /** Air whose combat is finished this turn: it retreated with the ground force
   *  (spec §6.4) or completed a strategic bombing raid (spec §7). It no longer
   *  requires or joins a battle and simply flies home in noncombat. Without this,
   *  air left stranded over an enemy territory re-flags the space as a pending
   *  battle (live reports: fighters/bombers stuck after a retreat; SBR bombers
   *  dragged into a fight to the death). */
  combatDone?: boolean;
  /** Space this unit launched its combat move from (retreat legality, spec §6.4). */
  origin?: string;
  /** Transport that has unloaded its cargo this turn — it is done for the turn
   *  (a transport unloads once). Distinguishes "moved 2 but can still load/unload
   *  in place" from "already dropped its troops". */
  unloaded?: boolean;
  /** Factory: limited production (built or captured, spec §9.3). */
  factoryLimited?: boolean;
  /** Factory: usable from this globalTurn on (captured complexes wait one turn, spec §6.6). */
  factoryReadyTurn?: number;
}

export interface TerritoryState {
  /** Controlling power; null for sea zones and unviolated neutrals. */
  owner: Power | null;
  units: Unit[];
  /** Unit ids the AA gun in this territory has already fired at this enemy turn.
   *  An AA gun fires once at EACH enemy aircraft per turn (spec §4.4, §6.2, p.13/18):
   *  tracked per-plane so aircraft arriving in separate move batches are all fired
   *  at, while a plane already shot at during overflight is not shot at again in the
   *  battle's AA step. Reset each turn in beginTurnSnapshot. */
  aaFiredAt?: number[];
}

export type Phase =
  | 'tech' | 'purchase' | 'combatMove' | 'combat' | 'noncombat' | 'mobilize' | 'gameOver';

export interface PendingHits {
  /** Who picks the casualties. */
  chooser: Power;
  /** Which side loses units. */
  side: 'attacker' | 'defender';
  hits: number;
  /** Unit ids eligible to be taken (e.g. sub hits exclude planes). */
  eligible: number[];
  /** Casualties fire back this round before removal (normal fire); false for AA/sub sneak hits. */
  firesBack: boolean;
}

export interface Battle {
  territory: string;
  attacker: Power;
  round: number;
  /** Where each attacking unit came from, for retreat legality (spec §6.4). */
  origins: Record<number, string>;
  /** Any attacker arrived by transport → no retreat from this land battle. */
  amphibious: boolean;
  /** Battleships eligible to shore-bombard (forfeited if a naval battle preceded, spec §5.4). */
  bombardIds: number[];
  /** Queue of casualty decisions awaiting selection. */
  pendingHits: PendingHits[];
  /** Defender units selected as casualties this round (fire back, then removed). */
  defenderCasualties: number[];
  /** attackerHits: defender picking casualties; defenderHits: attacker picking. */
  stage: 'attackerHits' | 'defenderHits' | 'subWithdrawAttacker' | 'subWithdrawDefender' | 'retreatDecision';
}

export interface PurchaseItem { type: UnitType }

export interface GameState {
  schemaVersion: 3;
  rng: number;
  /** Increments every power-turn. */
  globalTurn: number;
  /** Full USSR→USA cycles completed (economic victory checks, spec §11.2). */
  round: number;
  current: Power;
  phase: Phase;
  ipcs: Record<Power, number>;
  techs: Record<Power, Tech[]>;
  /** Powers whose capital is enemy-held surrendered their IPCs and collect nothing (spec §6.7). */
  purchases: PurchaseItem[];
  techRolledThisTurn: boolean;
  rocketsFiredThisTurn: boolean;
  territories: Record<string, TerritoryState>;
  /** Strict neutrals not yet violated (spec §10). */
  neutrals: string[];
  nextUnitId: number;
  battle: Battle | null;
  /** Sea zones where a naval battle was fought this turn (gates bombardment + assault, spec §5.4). */
  navalBattlesFought: string[];
  /** Spaces friendly to `current` at the start of their turn (air landing, spec §4.3). */
  turnStartFriendly: string[];
  /** Territories where `current` had a usable-ownership factory at turn start (spec §9.2). */
  turnStartFactories: string[];
  /** Units placed this turn per factory territory (limited production, spec §9.3). */
  placedThisTurn: Record<string, number>;
  winner: Side | null;
  winReason: string | null;
  /** HOUSE RULE, off by default (null). When set, the Allies also win on
   *  economics once their combined production reaches this figure, checked at
   *  the end of a full round exactly like the Axis line. This is NOT a rulebook
   *  condition: spec §11.2 gives the Allies only the two-capital win, and the
   *  official optional rules (§12) add no economic line for them. Requested in
   *  live report banrukm6f4fe129o, whose real complaint was endgame length —
   *  once an Axis capital falls the result is decided long before the Allies can
   *  march on the second one. Offered for unranked games only, so standard and
   *  rated play keep the asymmetric conditions the AI is tuned against. */
  alliedEconWin?: number | null;
  /** HOUSE RULE, on by default. The standard Axis economic victory (combined
   *  production >= 84 at the end of a round, spec §11.2) is switched off when
   *  this is false, leaving the Axis the two-capital military win alone — which
   *  is a complete condition, so the game stays winnable by both sides rather
   *  than becoming an Allied-only race. Requested in live report
   *  xlrrvwa1v71n09h6 by a player with two dozen games against the AI: they win
   *  on production as the Axis nearly every time and said they had taken Moscow
   *  only "once or twice before winning on IPCs", i.e. the economic line ends
   *  the game before the military one can ever matter. Offered for unranked
   *  games only, so the rated ladder keeps the conditions the AI is tuned
   *  against. Positive rather than an "off" flag so that a save written before
   *  this existed — where the field is absent — reads as the standard game via
   *  `?? true`, and no migration is needed. */
  axisEconVictory?: boolean;
  /** HOUSE RULE, off by default. Heavy Bombers in Classic roll three dice and
   *  EVERY hit counts, which makes one bomber worth two hits on average and is
   *  the single strongest thing a tech roll can produce. With this on, a heavy
   *  bomber instead rolls TWO dice and keeps only the best — the rule later
   *  published for the same technology — so it is much likelier to hit but can
   *  never score more than one hit in a battle. "Best" flips meaning by context:
   *  the LOWEST face in combat (a hit is face <= attack value), the HIGHEST in a
   *  strategic bombing raid (the face IS the damage). Requested twice in live
   *  reports 43ybach57afjh7ff and vyha1uq5azhz9ay6. Offered for unranked games
   *  only, so the rated ladder keeps the combat odds the AI is tuned against.
   *  Optional rather than versioned: a save without it reads as the standard
   *  game, so no migration is needed. */
  heavyBombersBestOfTwo?: boolean;
  log: LogEntry[];
  /** Every power played by the AI, however it is driven — the human-vs-AI turn
   *  separator for the game-log upload, the AI turn summary, the opening-book
   *  miner and the triage scripts. Set at game creation (see `resolveAiSeats`).
   *  Games created before 2026-11-17 record only legacy seats here, so a rated
   *  game against the AI from before then reads as having none. */
  ai?: Power[];
  /** Monotonic action counter (one per successfully applied action). Lets the
   *  undo feature identify the previous game position unambiguously under the
   *  append-only snapshot store. Optional/self-healing: snapshots without it
   *  count from 0 on their next action. */
  seq?: number;
}

export type Action =
  | { kind: 'rollTech'; dice: number }
  | { kind: 'purchase'; order: Partial<Record<UnitType, number>> }
  | { kind: 'endPhase' }
  // path[0] = current space, last = destination. Cargo (and carried fighters) listed in `carry`.
  | { kind: 'move'; unitIds: number[]; path: string[]; carry?: number[]; sbr?: boolean }
  | { kind: 'load'; unitIds: number[]; transportId: number }
  | { kind: 'offload'; transportId: number; to: string }
  | { kind: 'startBattle'; territory: string }
  | { kind: 'chooseCasualties'; unitIds: number[] }
  | { kind: 'retreat'; to: string }
  | { kind: 'continueBattle' }
  | { kind: 'withdrawSubs'; unitIds: number[]; to: string }
  | { kind: 'pass' }
  | { kind: 'rocketAttack'; from: string; target: string }
  // `count` places that many identical units in one action (the UI's "all N"
  // button); all-or-nothing, since a failed action leaves state untouched.
  | { kind: 'place'; type: UnitType; territory: string; seaZone?: string; count?: number }
  | { kind: 'surrender' };

export interface EngineResult { ok: boolean; reason?: string }
