import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type { CompletePreview, PhaseRef, Deadline, DocRequirement, MailThread, Project, ProjectFiles, ProjectGroup, SpStatus, SyncJob, TodoTask, JiraStatus, WorklogProposal, SecretaryJob, MinuteJob, AskEntry, AskJob, VoiceLabelPatch, CezanneStatus, CezanneJob, OvertimeMonth } from './models';

/** Write operations. Reads use httpResource() directly in the pages. */
@Injectable({ providedIn: 'root' })
export class Api {
  private readonly http = inject(HttpClient);

  /** "Create minute": pjm-minutes run on the recorded meeting date from..to (HH:MM:SS). */
  createMinute(date: string, from: string, to: string) {
    return firstValueFrom(this.http.post<MinuteJob>('/api/minutes', { date, from, to }));
  }

  /** Name / project / meeting of the recording starting at `from` (HH:MM:SS). */
  setVoiceLabel(date: string, from: string, patch: VoiceLabelPatch) {
    return firstValueFrom(this.http.put<unknown>('/api/voice/label', { date, from, ...patch }));
  }

  /** Join the recording starting at `from` to the one before it (join = true), or split it off again. */
  joinVoice(date: string, from: string, join: boolean) {
    return firstValueFrom(this.http.post<unknown>('/api/voice/join', { date, from, join }));
  }

  /** "Ask": a question answered by Claude from the last `days` days of mail, recaps and meeting recaps. */
  ask(question: string, days: number, followUp: number[]) {
    return firstValueFrom(this.http.post<AskEntry>('/api/ask', { question, days, followUp }));
  }

  askJob() {
    return firstValueFrom(this.http.get<AskJob | null>('/api/ask/job'));
  }

  deleteAsk(id: number) {
    return firstValueFrom(this.http.delete<unknown>(`/api/ask/${id}`));
  }

  minuteJob() {
    return firstValueFrom(this.http.get<MinuteJob | null>('/api/minutes/job'));
  }

  updateProject(id: string, body: Partial<Project>) {
    return firstValueFrom(this.http.patch<Project>(`/api/projects/${id}`, body));
  }

  /** Move a phase's due date by one week (days = 7 or -7); Jira phases are changed in Jira. */
  shiftDeadline(id: string, days: 7 | -7) {
    return firstValueFrom(this.http.post<{ id: string; from: string; dueDate: string; planningEnd: string | null; warning?: string }>(
      `/api/deadlines/${encodeURIComponent(id)}/shift`, { days }));
  }

  /** Dry run of "complete phase": the phase(s) next in line that would be started. */
  completePreview(id: string) {
    return firstValueFrom(this.http.get<CompletePreview>(`/api/deadlines/${encodeURIComponent(id)}/complete`));
  }

  /** Complete a phase in Jira and start the phase(s) next in line. */
  completePhase(id: string) {
    return firstValueFrom(this.http.post<{ id: string; status: string; started: (PhaseRef & { ok: boolean; error?: string })[] }>(
      `/api/deadlines/${encodeURIComponent(id)}/complete`, {}));
  }

  updateMail(id: string, body: Partial<Pick<MailThread, 'userState' | 'snoozedUntil' | 'projectId'>>) {
    return firstValueFrom(this.http.patch<MailThread>(`/api/mail/${id}`, body));
  }

  addDoc(projectId: string, body: { title: string; repository: 'sharepoint' | 'confluence'; phase?: string; requiredFrom?: string;
    locationHint?: string; foundUrl?: string }) {
    return firstValueFrom(this.http.post<DocRequirement>(`/api/projects/${encodeURIComponent(projectId)}/docs`, body));
  }

  updateDoc(id: string, body: Partial<Pick<DocRequirement, 'waived' | 'locationHint' | 'phase'>> & { confirmed?: boolean }) {
    return firstValueFrom(this.http.patch<DocRequirement>(`/api/docs/${id}`, body));
  }

  createGroup(name: string, color: string | null) {
    return firstValueFrom(this.http.post<ProjectGroup>('/api/groups', { name, color }));
  }

  updateGroup(id: number, body: Partial<Pick<ProjectGroup, 'name' | 'color' | 'sort'>>) {
    return firstValueFrom(this.http.patch<ProjectGroup>(`/api/groups/${id}`, body));
  }

  deleteGroup(id: number) {
    return firstValueFrom(this.http.delete<{ ok: boolean }>(`/api/groups/${id}`));
  }

  /** refresh: re-read the OneDrive copy of the project folder first. */
  projectFiles(projectId: string, refresh = true) {
    return firstValueFrom(this.http.get<ProjectFiles>(`/api/projects/${encodeURIComponent(projectId)}/files?refresh=${refresh}`));
  }

  saveSharePoint(body: Partial<Pick<SpStatus, 'enabled' | 'localRoot' | 'webBase'>>) {
    return firstValueFrom(this.http.put<SpStatus>('/api/settings/sharepoint', body));
  }

  scanSharePoint() {
    return firstValueFrom(this.http.post<{ mapped: number; projects: number; files: number; discovered: number; status: SpStatus }>('/api/sharepoint/scan', {}));
  }

  /** location = path below the project folder, or a full link. */
  setDocLocation(id: string, location: string) {
    return firstValueFrom(this.http.put<DocRequirement>(`/api/docs/${encodeURIComponent(id)}/location`, { location }));
  }

  clearDocLocation(id: string) {
    return firstValueFrom(this.http.delete<DocRequirement>(`/api/docs/${encodeURIComponent(id)}/location`));
  }

  addTask(body: { title: string; dueDate?: string | null; notes?: string | null; importance?: string; projectId?: string | null }) {
    return firstValueFrom(this.http.post<TodoTask>('/api/todo', body));
  }

  updateTask(id: string, body: Partial<Pick<TodoTask, 'title' | 'dueDate' | 'notes' | 'importance' | 'projectId'>> & { completed?: boolean }) {
    return firstValueFrom(this.http.patch<TodoTask>(`/api/todo/${encodeURIComponent(id)}`, body));
  }

  saveAutoTodos(enabled: boolean) {
    return firstValueFrom(this.http.put<{ enabled: boolean; created: number; moved: number }>('/api/settings/autotodo', { enabled }));
  }

  createProjectAutoTodos(projectId: string) {
    return firstValueFrom(this.http.post<{ created: number; moved: number }>(`/api/projects/${encodeURIComponent(projectId)}/autotodos`, {}));
  }

  deleteProjectAutoTodos(projectId: string) {
    return firstValueFrom(this.http.delete<{ deleted: number }>(`/api/projects/${encodeURIComponent(projectId)}/autotodos`));
  }

  worklogProposal(date: string, scope: 'day' | 'week' = 'day') {
    return firstValueFrom(this.http.get<WorklogProposal>(`/api/worklog?date=${date}&scope=${scope}`));
  }

  logWork(date: string, entries: { key: string; hours: number; comment?: string; date?: string }[]) {
    return firstValueFrom(this.http.post<{ results: { key: string; date: string; hours: number; ok: boolean; error?: string }[]; loggedHours: number }>(
      '/api/worklog', { date, entries }));
  }

  saveJira(body: { site?: string; email?: string; token?: string; tempoToken?: string; clear?: boolean; clearTempo?: boolean }) {
    return firstValueFrom(this.http.put<JiraStatus>('/api/settings/jira', body));
  }

  runAutoTodos() {
    return firstValueFrom(this.http.post<{ created: number; moved: number }>('/api/todo/auto/run', {}));
  }

  deleteTask(id: string) {
    return firstValueFrom(this.http.delete<{ ok: boolean }>(`/api/todo/${encodeURIComponent(id)}`));
  }

  linkEpic(key: string, projectId: string) {
    return firstValueFrom(this.http.patch(`/api/jira/epics/${key}`, { projectId }));
  }

  addDeadline(projectId: string, title: string, dueDate: string) {
    return firstValueFrom(this.http.post<Deadline>(`/api/projects/${projectId}/deadlines`, { title, dueDate }));
  }

  updateDeadline(id: string, body: Partial<Pick<Deadline, 'title' | 'dueDate' | 'state'>>) {
    return firstValueFrom(this.http.patch<Deadline>(`/api/deadlines/${id}`, body));
  }

  startSync(mode: SyncJob['mode'], lang: 'it' | 'en', mailDays: number | null = null) {
    return firstValueFrom(this.http.post<SyncJob>('/api/sync/run', { mode, lang, mailDays }));
  }

  /** First opening of the day: the backend starts a sync unless one already ran today. */
  autoSync(mode: SyncJob['mode'], lang: 'it' | 'en') {
    return firstValueFrom(this.http.post<{ started: boolean; reason: string; job: SyncJob | null }>('/api/sync/auto', { mode, lang }));
  }

  currentSyncJob() {
    return firstValueFrom(this.http.get<SyncJob | null>('/api/sync/jobs/current'));
  }

  /** Secretary: closes an item in the ledger (through ledger.mjs apply). */
  closeSecretaryItem(id: string, reason?: string) {
    return firstValueFrom(this.http.post<{ ok: boolean; report: string }>(`/api/secretary/items/${encodeURIComponent(id)}/close`, { reason }));
  }

  /** Secretary: approve / reject a documentation proposal, or put it back to pending. */
  decideSecretaryProposal(id: string, status: 'approved' | 'rejected' | 'pending', note?: string) {
    return firstValueFrom(this.http.patch<{ ok: boolean; report: string }>(`/api/secretary/proposals/${encodeURIComponent(id)}`, { status, note }));
  }

  startSecretary(mode: SecretaryJob['mode'], lang: 'it' | 'en') {
    return firstValueFrom(this.http.post<SecretaryJob>('/api/secretary/run', { mode, lang }));
  }

  currentSecretaryJob() {
    return firstValueFrom(this.http.get<SecretaryJob | null>('/api/secretary/jobs/current'));
  }

  importSnapshot(force = false) {
    return firstValueFrom(
      this.http.post<{ imported: boolean; reason?: string; warnings?: string[] }>(`/api/sync/import?force=${force}`, {}),
    );
  }

  /** Cezanne overtime: bridge extension connected, running job and the requests already filed (for one day). */
  cezanneStatus(date?: string) {
    return firstValueFrom(this.http.get<CezanneStatus>(`/api/cezanne/status${date ? `?date=${date}` : ''}`));
  }

  cezanneJob() {
    return firstValueFrom(this.http.get<CezanneJob | null>('/api/cezanne/job'));
  }

  /** Files one overtime request (draft = leave it in "Bozza"). */
  fileOvertime(body: { date: string; hours: number; start: string; projectId: string; note: string; draft: boolean }) {
    return firstValueFrom(this.http.post<CezanneJob>('/api/cezanne/overtime', body));
  }

  /** Straordinari calendar data for a month (YYYY-MM), from the cached Cezanne list. */
  overtimeMonth(month: string) {
    return firstValueFrom(this.http.get<OvertimeMonth>(`/api/cezanne/month?month=${month}`));
  }

  /** Re-reads the Cezanne absence list through the connected Cezanne tab. */
  refreshCezanne() {
    return firstValueFrom(this.http.post<{ fetchedAt: string; count: number }>('/api/cezanne/refresh', {}));
  }
}
