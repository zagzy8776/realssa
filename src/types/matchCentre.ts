/** Shared types for the Google-style Match Centre. */

export type MatchStatus = 'scheduled' | 'live' | 'finished' | 'cancelled';

export type MatchTab = 'overview' | 'timeline' | 'lineups' | 'stats' | 'table';

export interface MatchTeam {
  name: string;
  crest?: string;
  score: number;
  /** League table position if known (e.g. 2). */
  position?: number | null;
  shortName?: string;
}

export interface MatchScorer {
  team: 'home' | 'away';
  name: string;
  minute: string;
  ownGoal?: boolean;
  penalty?: boolean;
}

export type TimelineKind =
  | 'goal'
  | 'own_goal'
  | 'penalty'
  | 'yellow'
  | 'red'
  | 'sub'
  | 'ht'
  | 'ft'
  | 'kickoff'
  | 'var'
  | 'info';

export interface TimelineEvent {
  id: string;
  minute: string;
  kind: TimelineKind;
  team?: 'home' | 'away';
  title: string;
  detail?: string;
}

export type PitchEvent = 'goal' | 'yc' | 'rc' | 'sub_out' | 'sub_in' | 'assist';

export interface PitchPlayer {
  id: string;
  name: string;
  number?: number | null;
  rating?: number | null;
  photo?: string | null;
  events?: PitchEvent[];
  /** 0–100 coordinates on the half pitch (attacking upward for that team). */
  x: number;
  y: number;
}

export interface BenchPlayer {
  id: string;
  name: string;
  number?: number | null;
  rating?: number | null;
  photo?: string | null;
  /** e.g. "45' ↑" or "65' ↓" */
  note?: string;
  events?: PitchEvent[];
}

export interface TeamLineup {
  formation: string;
  starters: PitchPlayer[];
  bench: BenchPlayer[];
  coach?: string | null;
}

export interface MatchStatRow {
  label: string;
  home: number;
  away: number;
  /** If true, higher is better (default). Possession etc. use same. */
  invert?: boolean;
}

export interface TableRow {
  rank: number;
  team: string;
  crest?: string;
  played: number;
  gd: number;
  pts: number;
  highlight?: 'home' | 'away';
}

export interface MatchPhoto {
  url: string;
  caption: string;
}

export interface MatchCentreDetail {
  id: string;
  league: string;
  matchday?: string | null;
  status: MatchStatus;
  minute?: string | null;
  kickoff: string;
  venue?: string | null;
  home: MatchTeam;
  away: MatchTeam;
  scorers: MatchScorer[];
  events: TimelineEvent[];
  lineups?: {
    home: TeamLineup;
    away: TeamLineup;
  } | null;
  stats?: MatchStatRow[] | null;
  table?: TableRow[] | null;
  photo?: MatchPhoto | null;
  /** Stream / cinema handoff */
  canWatch?: boolean;
  exactEmbedUrl?: string | null;
  eventTitle?: string;
}
