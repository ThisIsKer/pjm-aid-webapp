export type Rag = 'green' | 'amber' | 'red' | 'grey';

export interface Project {
  id: string;
  name: string;
  client: string | null;
  description: string | null;
  phase: string | null;
  status: Rag;
  suggestedStatus: Rag | null;
  suggestedReason: string | null;
  pmNote: string | null;
  jiraKeys: string[];
  sharepointUrl: string | null;
  confluenceSpace: string | null;
  mailKeywords: string[];
  mailDomains: string[];
  active: boolean;
  role: 'pm' | 'contributor';
  origin: 'manual' | 'jira';
  // computed by the API
  currentPhase: { name: string; startsOn: string | null } | null;
  jiraRag: Rag;
  jiraRagReason: string;
  openPhases: number;
  overdue: number;
  atRisk: number;
  dataGaps: number;
  nextDeadline: string | null;
  needsReply: number;
  missingDocs: number;
  uncheckedDocs: number;
  attentionDocs: number;
  sharepointFolderUri: string | null;
  groupId: number | null;
  groupName: string | null;
  groupColor: string | null;
}

export interface ProjectGroup {
  id: number;
  name: string;
  color: string | null;
  sort: number;
  projectCount?: number;
}

export type Flag = 'overdue' | 'at_risk' | 'missing_due' | 'missing_start' | 'missing_estimate';

export interface JiraEpic {
  key: string;
  projectId: string | null;
  projectName?: string | null;
  summary: string | null;
  status: string | null;
  mine: boolean;
  url: string | null;
  active: boolean;
}

export interface Deadline {
  id: string;
  projectId: string | null;
  effProjectId: string | null;
  projectName?: string | null;
  epicKey: string | null;
  epicSummary: string | null;
  title: string;
  phaseName: string | null;
  startDate: string | null;
  dueDate: string | null;
  source: 'jira' | 'manual' | 'claude';
  sourceRef: string | null;
  url: string | null;
  statusName: string | null;
  assignee: string | null;
  assignedToMe: boolean;
  originalHours: number | null;
  remainingHours: number | null;
  openSubtasks: { key: string; summary: string; assignee?: string | null }[];
  state: 'open' | 'done';
  flags: Flag[];
}

/** A Jira phase as returned by the complete-phase endpoints. */
export interface PhaseRef { key: string; summary: string; startDate: string | null; status: string | null }
export interface CompletePreview { id: string; summary: string; nextStart: string | null; toStart: PhaseRef[]; running: PhaseRef[] }

export type MailCategory = 'needs_reply' | 'waiting' | 'fyi';

export interface MailThread {
  id: string;
  projectId: string | null;
  projectName?: string | null;
  subject: string;
  counterpart: string | null;
  lastMessageAt: string | null;
  lastFromMe: boolean;
  category: MailCategory;
  urgency: 'high' | 'normal' | 'low';
  summary: string | null;
  webLink: string | null;
  userState: 'open' | 'done' | 'snoozed';
  snoozedUntil: string | null;
  /** Latest reply sent on the thread by a DDM / Archiva colleague (not me). */
  colleagueReplyBy: string | null;
  colleagueReplyOrg: 'ddm' | 'archiva' | null;
  colleagueReplyAt: string | null;
}

export interface DocRequirement {
  id: string;
  projectId: string;
  projectName?: string;
  phase: string | null;
  title: string;
  repository: 'sharepoint' | 'confluence';
  locationHint: string | null;
  requiredFrom: string | null;
  checkStatus: 'missing' | 'present' | 'outdated' | 'unknown';
  state: DocState;
  foundUrl: string | null;
  foundPath: string | null;
  foundModifiedAt: string | null;
  confirmedAt: string | null;
  checkedAt: string | null;
  /** Location chosen by the user (kept over Claude's matching). */
  pinned: boolean;
  waived: boolean;
  required: boolean;
  projectPhase?: string | null;
  projectFolderUrl?: string | null;
  projectClient?: string | null;
}

/** ok = confirmed by you · new = found, not confirmed yet · updated = changed after your OK · missing · unchecked · waived */
export type DocState = 'ok' | 'new' | 'updated' | 'missing' | 'unchecked' | 'waived';

export interface SyncRun {
  id: number;
  generatedAt: string | null;
  importedAt: string;
  counts: Record<string, number>;
  warnings: string[];
}

export interface Dashboard {
  today: string;
  horizon: string;
  kpis: { activeProjects: number; overdue: number; atRisk: number; dueSoon: number; needsReply: number; missingDocs: number; uncheckedDocs: number; attentionDocs: number;
    /** Things waiting on me according to the secretary ledger (null = no ledger yet). */
    secretaryOnMe: number | null };
  projects: Project[];
  deadlines: Deadline[];
  lastSync: SyncRun | null;
}

export interface ProjectDetail extends Project {
  pmNote: string | null;
  epics: JiraEpic[];
  deadlines: Deadline[];
  mailThreads: MailThread[];
  docRequirements: DocRequirement[];
  /** Automatic to-dos of the project. */
  autoTodos: { open: number; total: number };
}

export interface SyncStep { at: string; label: string; count: number }

export interface SyncJob {
  id: number;
  mode: 'daily' | 'docs' | 'jira';
  origin?: 'manual' | 'auto';
  /** Explicit mail window (last N days); null = since the last sync. */
  mailDays?: number | null;
  status: 'running' | 'ok' | 'error';
  startedAt: string;
  finishedAt?: string | null;
  steps: SyncStep[];
  resultText?: string | null;
  denials: string[];
  error?: string | null;
  costUsd?: number | null;
  imported?: boolean;
}

export interface AgentStatus { available: boolean; version: string | null; bin: string; running: boolean }

export interface TodayActivity {
  id: string; projectId: string | null; projectName: string | null; epicSummary: string | null; title: string;
  phaseName: string | null; source: string; url: string | null; startDate: string | null; dueDate: string;
  remainingHours: number | null; hoursToday: number | null; overdue: boolean; dueToday: boolean; flags: Flag[];
  openSubtasks: { key: string; summary: string }[];
}

export interface Meeting {
  id: string; subject: string; start: string; end: string; isAllDay: boolean; location: string | null;
  onlineUrl: string | null; organizerName: string | null; isOrganizer: boolean; showAs: string | null;
  webLink: string | null; attendeeCount: number; client: string | null; projectIds: string[];
}

/** A task of the to-do list (kept in the app). */
export interface TodoTask {
  id: string; title: string; notes: string | null; dueDate: string | null; importance: 'normal' | 'high' | string;
  status: 'notStarted' | 'completed' | string; completedAt: string | null; projectId: string | null; projectName: string | null;
  /** app = added by you, auto = created from the Jira planning */
  origin?: 'app' | 'auto' | string;
  /** Automatic to-dos: rule, phase info and the title in each language (null once you rename it). */
  autoRule?: string | null;
  autoInfo?: { phase: string; anchor: 'start' | 'end'; date: string; keys: string[] } | null;
  autoTitles?: Record<string, string> | null;
}

export interface WorklogDay {
  date: string; capacityHours: number; meetingHours: number; availableHours: number; loggedDayHours: number | null;
  items: { key: string; title: string; project: string | null; url: string | null; plannedHours: number | null;
    remainingHours: number | null; loggedHours: number | null; proposedHours: number; overdue: boolean }[];
}
export interface WorklogProposal {
  scope: 'day' | 'week'; from: string; to: string; connected: boolean; via: 'tempo' | 'jira' | null; warning: string | null;
  days: WorklogDay[];
}
export interface JiraStatus {
  site: string; email: string | null; hasToken: boolean; connected: boolean; displayName: string | null;
  hasTempoToken: boolean; tempoConnected: boolean;
}

export interface AutoTodoRule { id: string; phases: string[]; title: string; titles?: Record<string, string>; anchor: 'start' | 'end'; daysBefore: number }

export interface WeekPlan {
  today: string; from: string; to: string; capacityHours: number; activityHours: number; meetingHours: number;
  days: { day: string; isToday: boolean; activities: TodayActivity[]; activityHours: number; meetingHours: number; meetingCount: number }[];
}

export interface DayPlan {
  today: string; day: string; isToday: boolean; capacityHours: number; activityHours: number; meetingHours: number;
  activities: TodayActivity[]; meetings: Meeting[]; calendarSyncedAt: string | null;
}

/** A file of the project's SharePoint folder, as listed by Claude's last documentation check. */
export interface ProjectFile { path: string; url: string; modifiedAt: string | null; size: number | null }
export interface ProjectFiles { folderUrl: string | null; scannedAt: string | null; source: 'local' | 'claude'; files: ProjectFile[] }

/** SharePoint "Progetti Clienti" synced by OneDrive on this PC. */
export interface SpStatus {
  enabled: boolean; localRoot: string; webBase: string; available: boolean;
  projects: number; mapped: number; lastScanAt: string | null;
}

// ---------- Secretary (pjm-secretary ledger) ----------
export type SecItemType = 'decision' | 'open_point' | 'action' | 'question' | 'waiting_on' | 'technical' | 'date' | 'risk';
export type SecThreadState = 'needs_reply' | 'waiting' | 'fyi' | 'none';

/** One line of the secretary page: a ledger item, or a mail / Teams thread. */
export interface SecEntry {
  id: string; kind: 'item' | 'thread'; type: SecItemType | SecThreadState; projectId: string; projectName: string | null;
  appProjectId: string | null; text: string; detail: string | null; owner: string | null; counterpart: string | null;
  due: string | null; eventDate: string | null; status: 'open' | 'reference' | 'closed'; urgency: 'high' | 'normal' | 'low' | null;
  since: string; lastUpdated: string; link: string | null; sourceKind: string | null; ownerMissing: boolean;
}

export interface SecProposal {
  id: string; createdAt: string; projectId: string; projectName: string | null; appProjectId: string | null;
  kind: 'update' | 'create'; status: 'pending' | 'stale' | 'approved' | string; rationale: string; needsTemplate?: boolean;
  target: { location: 'shared' | 'personal'; docType: string; path: string; webUrl?: string; baseModifiedAt?: string };
  changes: { op: string; locator?: unknown; content: unknown; itemIds?: string[] }[];
  sources: { kind: string; at: string; from?: string; link: string | null }[];
  decision?: { at: string; note?: string };
}

export interface SecDocChange {
  at: string; repository: string; name: string; url: string; change: string; path?: string; modifiedBy?: string;
  projectId: string; projectName: string | null; appProjectId: string | null;
}

export interface SecretaryJob {
  id: number; mode: 'ingest' | 'recap' | 'summary'; status: 'running' | 'ok' | 'error'; startedAt: string; finishedAt?: string | null;
  steps: { at: string; label: string; count: number }[]; resultText?: string | null; denials: string[]; error?: string | null;
  costUsd?: number | null; applied?: boolean;
}

export interface SecretaryOverview {
  available: boolean; ledgerDir?: string; today: string; horizon: string; days: number;
  lastRun: { mail?: string; teams?: string; voice?: string; docs?: string; recap?: string };
  kpis: { onMe: number; needsReply: number; waiting: number; proposals: number; approved: number; risks: number; unassigned: number };
  onMe: SecEntry[]; waiting: SecEntry[]; openPoints: SecEntry[]; risks: SecEntry[]; dates: SecEntry[]; decisions: SecEntry[];
  docChanges: SecDocChange[]; proposals: SecProposal[]; unassigned: SecEntry[];
  projects: { projectId: string; appProjectId: string | null; projectName: string | null; open: number }[];
  recapDates: string[]; job: SecretaryJob | null; agentAvailable: boolean;
}

export interface SecRecapLine { text: string; urgency?: 'high' | 'normal' | 'low'; itemId?: string; threadKey?: string; link: string | null }
export interface SecRecap {
  date: string | null; dates: string[];
  recap: null | {
    date: string; generatedAt: string; language?: string; pendingProposals: number; unassigned: string[]; notes?: string[];
    projects: { projectId: string; appProjectId: string | null; name: string; changedToday: SecRecapLine[]; waitingOnMe: SecRecapLine[];
      waitingOnOthers: SecRecapLine[]; documentation: SecRecapLine[]; jira: SecRecapLine[] }[];
    tomorrow: { start: string; end?: string; subject: string; projectId?: string }[];
  };
}

export interface SecEvent { at: string; kind: string; projectId: string; projectName: string | null; appProjectId: string | null; ref?: string; text: string; link: string | null }
export interface SecRunReport { file: string; mode: string | null; at: string | null; fromApp: boolean; text: string }

export interface VoiceSettings {
  enabled: boolean; language: string; exe: string; model: string; threads: number; url: string;
  autoStart: boolean; autoStartMinutes: number; silenceStopMinutes: number;
}
export interface VoiceStatus extends VoiceSettings {
  listening: boolean; stoppedReason: string | null; server: 'stopped' | 'starting' | 'ready' | 'error'; serverError: string | null;
  exeFound: string | null; modelFound: string | null; defaultsDir: string; port: number; today: number;
  lastText: string | null; lastAt: string | null; voiceDir: string;
  autoStartDue: { id: string; subject: string; start: string } | null;
  autoMeeting: { subject: string; start: string } | null;
  nextMeeting: { subject: string; start: string } | null;
}
export interface VoiceLine { index: number; time: string; text: string }
export interface VoiceMeeting {
  id: string; subject: string; start: string; end: string; organizerName: string | null; attendees: string[];
  webLink: string | null; isOrganizer: boolean; client: string | null; projects: { id: string; name: string }[];
}
export interface VoiceSummary { file: string; title: string; from: string; to: string; project: string | null; note: string | null; createdAt: string; body: string }
export interface VoiceDiscussion {
  id: string; from: string; to: string; fromIso: string; toIso: string; meeting: VoiceMeeting | null;
  lines: VoiceLine[]; words: number; summary: VoiceSummary | null;
  name: string | null; project: string | null; meetingSource: 'auto' | 'manual'; joined: string[];
}
export interface VoiceDay { date: string; discussions: VoiceDiscussion[]; meetingsWithoutAudio: VoiceMeeting[]; calendarSynced: boolean }

/** Meeting minutes (/api/minutes): recordings (in a calendar meeting or uncategorized) and the minutes written by pjm-minutes. */
export type MinuteLang = 'it' | 'en';
export interface MinuteDoc { file: string; title: string; from: string; to: string; createdAt: string; body: string }
export interface MinuteRow {
  id: string; date: string; from: string; to: string; meeting: VoiceMeeting | null; lines: number; words: number;
  minutes: Record<MinuteLang, MinuteDoc | null>;
  name: string | null; project: { id: string; name: string } | null; meetingSource: 'auto' | 'manual';
  /** Start times of the recordings joined into this one; start time of the recording before it. */
  joined: string[]; prevFrom: string | null;
}
export interface DayMeetingRef { id: string; subject: string; start: string; end: string }
/** Changes to a recording; meetingId: a meeting id, 'none' (no meeting) or '' (automatic). */
export interface VoiceLabelPatch { name?: string; project?: string; meetingId?: string }
export interface MinuteJob {
  id: number; status: 'running' | 'ok' | 'error'; startedAt: string; finishedAt?: string; date: string; from: string; to: string;
  base: string; written: MinuteLang[]; steps: { at: string; label: string; count: number }[]; error?: string; costUsd?: number;
}
export interface MinutesList { rows: MinuteRow[]; meetings: Record<string, DayMeetingRef[]>; job: MinuteJob | null; model: string; effort: string }

/** Cezanne HR overtime ("DDM Lavoro straordinario"), see docs/CEZANNE.md. */
export type OvertimeStep = 'browser' | 'start' | 'viewForTask' | 'retrieve' | 'save' | 'hours' | 'submit';
export interface OvertimeEntry {
  id: string; at: string; date: string; hours: number; start: string; end: string; note: string; draft: boolean;
  projectId: string | null; projectName: string | null;
  status: 'sent' | 'draft' | 'failed'; step: OvertimeStep | null; error: string | null; instanceGuid: string | null;
}
export interface CezanneJob {
  id: number; status: 'running' | 'ok' | 'error'; step: OvertimeStep | null;
  startedAt: string; finishedAt?: string; entry: OvertimeEntry | null; error: string | null;
}
export interface CezanneStatus {
  /** A signed-in Cezanne tab with the PJM bridge extension is polling the app. */
  extension: boolean; templates: { capturedAt: string; startUrl: string } | null;
  job: CezanneJob | null; entries: OvertimeEntry[];
}
export interface CezanneEvent {
  guid: string; from: string; to: string; type: string; overtime: boolean;
  status: string; statusText: string; hours: number | null; comment: string; reason: string | null;
  approver: string | null; submitted: string | null; replied: string | null; commences: string | null; finishes: string | null;
  workflowId: string | null; inWorkflow: boolean; hidden: boolean;
  history: { at: string; status: string; by: string | null; active: boolean }[];
}
/** Straordinari calendar: cached Cezanne requests touching the month + the app's own filing log. */
export interface OvertimeMonth {
  month: string; fetchedAt: string | null; extension: boolean; listAvailable: boolean; pageUrl: string | null;
  events: CezanneEvent[]; log: OvertimeEntry[];
}

/** A UAT or go-live (Live) phase of a project, for the UAT / go-live calendar. */
export interface UatGoLivePeriod {
  id: string; projectId: string; projectName: string | null; epicKey: string | null; epicSummary: string | null; title: string;
  phase: 'UAT' | 'Live'; startDate: string | null; dueDate: string | null; state: 'open' | 'done' | string;
  status: string | null; assignee: string | null; url: string | null; flags: string[];
}
export interface UatGoLiveData { today: string; periods: UatGoLivePeriod[] }

/** "Ask": questions answered by Claude from mail, daily recaps and meeting recaps (backend/src/ask.ts). */
export interface AskSources { recaps: number; meetings: number; mails: number }
export interface AskEntry {
  id: number; question: string; days: number; askedAt: string; finishedAt?: string; status: 'running' | 'ok' | 'error';
  answer?: string; error?: string; costUsd?: number; sources: AskSources; truncated: boolean; followUp: number[];
}
export interface AskJob extends AskEntry { step: string }
export interface AskData { history: AskEntry[]; job: AskJob | null; model: string; effort: string }
