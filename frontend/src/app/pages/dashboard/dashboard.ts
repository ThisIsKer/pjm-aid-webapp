import { Component, computed, effect, inject, signal } from '@angular/core';
import { DatePipe, NgTemplateOutlet } from '@angular/common';
import { httpResource } from '@angular/common/http';
import { HttpErrorResponse } from '@angular/common/http';
import { RouterLink } from '@angular/router';
import { Api } from '../../core/api';
import { I18n, TPipe, jiraReason } from '../../core/i18n';
import type { CompletePreview, Dashboard, DayPlan, Deadline, Flag, Meeting, Project, ProjectGroup, Rag, WeekPlan } from '../../core/models';
import { FlagBadges } from '../../shared/flag-badges';
import { RagDot } from '../../shared/rag-dot';
import { SecretaryService } from '../../core/secretary';
import { SyncService } from '../../core/sync';
import { CalendarSyncService } from '../../core/calendar-sync';
import { TodoPanel } from '../../shared/todo-panel';
import { WorklogDialog } from '../../shared/worklog-dialog';
import { OvertimeDialog } from '../../shared/overtime-dialog';

const SEVERITY: Record<Rag, number> = { red: 0, amber: 1, green: 2, grey: 3 };
const FILTER_KEY = 'pjm.dashGroup';

type ProjectRow =
  | { key: string; header: { name: string | null; color: string | null; count: number }; project?: undefined }
  | { key: string; header?: undefined; project: Project };

@Component({
  selector: 'app-dashboard',
  imports: [DatePipe, NgTemplateOutlet, RouterLink, RagDot, FlagBadges, TPipe, TodoPanel, WorklogDialog, OvertimeDialog],
  templateUrl: './dashboard.html',
})
export class DashboardPage {
  private readonly sync = inject(SyncService);
  protected readonly cal = inject(CalendarSyncService);
  private readonly api = inject(Api);
  private readonly secretary = inject(SecretaryService);
  protected readonly i18n = inject(I18n);
  protected readonly data = httpResource<Dashboard>(() => '/api/dashboard');
  protected readonly plan = httpResource<DayPlan>(() => '/api/today');
  /** Activities card: day or week view (remembered in this browser). */
  protected readonly planView = signal<'day' | 'week'>(DashboardPage.stored('pjm.planView') === 'week' ? 'week' : 'day');
  protected readonly week = httpResource<WeekPlan>(() => (this.planView() === 'week' ? '/api/week' : undefined));
  protected readonly groups = httpResource<ProjectGroup[]>(() => '/api/groups');
  protected readonly syncMessage = signal<string | null>(null);
  protected readonly onlyMine = signal(false);

  /** '' = all groups, 'none' = ungrouped, otherwise a group id. Remembered in this browser. */
  protected readonly groupFilter = signal<string>(DashboardPage.storedFilter());

  private static stored(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  private static storedFilter(): string {
    try {
      return localStorage.getItem(FILTER_KEY) ?? '';
    } catch {
      return '';
    }
  }

  constructor() {
    effect(() => {
      const v = this.planView();
      try {
        localStorage.setItem('pjm.planView', v);
      } catch {
        /* session only */
      }
    });
    // reload when a sync (auto or from Settings) ends
    effect(() => {
      if (this.sync.completed()) this.reload();
    });
    // the secretary KPI follows secretary runs and changes made on its page
    effect(() => {
      if (this.secretary.completed()) this.data.reload();
    });
    effect(() => {
      const v = this.groupFilter();
      try {
        localStorage.setItem(FILTER_KEY, v);
      } catch {
        /* storage unavailable: keep the choice for this session only */
      }
    });
  }

  /** PM projects first, then by Jira severity, then name. */
  protected readonly projects = computed(() =>
    [...(this.data.value()?.projects ?? [])].sort((a: Project, b: Project) =>
      (a.role === b.role ? 0 : a.role === 'pm' ? -1 : 1) || SEVERITY[a.jiraRag] - SEVERITY[b.jiraRag] || a.name.localeCompare(b.name)),
  );

  /** Projects table rows: when custom groups exist, a header row per group (ungrouped last). */
  protected readonly projectRows = computed<ProjectRow[]>(() => {
    const projects = this.projects();
    const groups = this.groups.value() ?? [];
    const filter = this.groupFilter();
    const known = new Set(groups.map((g) => g.id));
    const ungrouped = projects.filter((p) => !p.groupId || !known.has(p.groupId));
    if (!groups.length) return projects.map((p) => ({ key: p.id, project: p }));

    const sections: { id: string; name: string | null; color: string | null; list: Project[] }[] = [
      ...groups.map((g) => ({ id: String(g.id), name: g.name, color: g.color, list: projects.filter((p) => p.groupId === g.id) })),
      { id: 'none', name: null, color: null, list: ungrouped },
    ];
    const rows: ProjectRow[] = [];
    for (const s of sections) {
      if (!s.list.length || (filter && filter !== s.id)) continue;
      rows.push({ key: `h-${s.id}`, header: { name: s.name, color: s.color, count: s.list.length } });
      for (const p of s.list) rows.push({ key: p.id, project: p });
    }
    return rows;
  });

  /** Deadlines card filter set by clicking the overdue / at-risk KPI tiles (null = all). */
  protected readonly phaseFilter = signal<Extract<Flag, 'overdue' | 'at_risk'> | null>(null);
  protected readonly flashDeadlines = signal(false);

  protected readonly deadlines = computed(() => {
    const f = this.phaseFilter();
    return (this.data.value()?.deadlines ?? []).filter((d) => (!this.onlyMine() || d.assignedToMe) && (!f || d.flags.includes(f)));
  });

  /** Phase being moved by a week (buttons disabled meanwhile) and the last error. */
  protected readonly shifting = signal<string | null>(null);
  protected readonly shiftError = signal<string | null>(null);
  protected readonly shiftWarning = signal<string | null>(null);
  protected canShift = (d: Deadline) => !!d.dueDate;

  /** Postpone (+7) or bring forward (-7) a phase; Jira phases are changed in Jira (due date + Planning End). */
  protected async shift(d: Deadline, days: 7 | -7) {
    this.shifting.set(d.id);
    this.shiftError.set(null);
    this.shiftWarning.set(null);
    try {
      const r = await this.api.shiftDeadline(d.id, days);
      if (r.warning) this.shiftWarning.set(`${d.id}: ${r.warning}`);
      this.data.reload();
      this.plan.reload();
      if (this.planView() === 'week') this.week.reload();
    } catch (err) {
      const msg = err instanceof HttpErrorResponse ? (err.error?.error ?? err.message) : String(err);
      this.shiftError.set(`${d.id}: ${msg}`);
    } finally {
      this.shifting.set(null);
    }
  }

  /** Complete an overdue / at-risk phase and start the next one(s) in line, after an inline confirmation. */
  protected readonly completing = signal<string | null>(null);
  protected readonly confirmComplete = signal<CompletePreview | null>(null);
  protected readonly completeDone = signal<string | null>(null);
  protected canComplete = (d: Deadline) => d.flags.includes('overdue') || d.flags.includes('at_risk');

  protected async askComplete(d: Deadline) {
    this.completing.set(d.id);
    this.shiftError.set(null);
    this.completeDone.set(null);
    try {
      this.confirmComplete.set(await this.api.completePreview(d.id));
    } catch (err) {
      this.shiftError.set(`${d.id}: ${this.errText(err)}`);
    } finally {
      this.completing.set(null);
    }
  }

  protected async complete(p: CompletePreview) {
    this.completing.set(p.id);
    try {
      const r = await this.api.completePhase(p.id);
      this.confirmComplete.set(null);
      const ok = r.started.filter((x) => x.ok).map((x) => x.key);
      const ko = r.started.filter((x) => !x.ok);
      this.completeDone.set(this.i18n.t('dash.completed', { k: p.id, s: r.status })
        + (ok.length ? ' · ' + this.i18n.t('dash.startedList', { l: ok.join(', ') }) : ''));
      if (ko.length) this.shiftError.set(ko.map((x) => x.error ?? x.key).join(' · '));
      this.reload();
    } catch (err) {
      this.shiftError.set(`${p.id}: ${this.errText(err)}`);
    } finally {
      this.completing.set(null);
    }
  }

  protected runningName = (p: { summary: string; status: string | null }) => `${p.summary}${p.status ? ` (${p.status})` : ''}`;

  private errText(err: unknown) {
    return err instanceof HttpErrorResponse ? (err.error?.error ?? err.message) : String(err);
  }

  /** Toggle the phase list behind a KPI tile; the list then matches the tile's count. */
  protected showPhases(f: 'overdue' | 'at_risk') {
    const on = this.phaseFilter() !== f;
    this.phaseFilter.set(on ? f : null);
    if (!on) return;
    this.onlyMine.set(false);
    document.getElementById('dash-deadlines')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    this.flashDeadlines.set(true);
    setTimeout(() => this.flashDeadlines.set(false), 1200);
  }

  /** Share of the 8-hour day taken by activities and meetings (for the load bar). */
  protected readonly load = computed(() => {
    const p = this.plan.value();
    if (!p) return null;
    const total = Math.max(p.capacityHours, p.activityHours + p.meetingHours);
    return { activities: (p.activityHours / total) * 100, meetings: (p.meetingHours / total) * 100, over: p.activityHours + p.meetingHours > p.capacityHours };
  });

  /** Phases with no hours left (and not overdue) are folded away: they only need closing in Jira. */
  protected readonly showIdle = signal(false);
  protected readonly activeActivities = computed(() => (this.plan.value()?.activities ?? []).filter((a) => a.overdue || a.hoursToday !== 0));
  protected readonly idleActivities = computed(() => (this.plan.value()?.activities ?? []).filter((a) => !a.overdue && a.hoursToday === 0));

  protected reason = (p: Project) => jiraReason(this.i18n, p);
  /** Width (%) of activities and meetings in a day's load bar. */
  protected dayShare(a: number, m: number, cap: number) {
    const total = Math.max(cap, a + m) || 1;
    return { a: (a / total) * 100, m: (m / total) * 100 };
  }
  protected isTentative = (m: Meeting) => m.showAs === 'tentative';

  protected reload() {
    this.data.reload();
    this.plan.reload();
    if (this.planView() === 'week') this.week.reload();
    this.groups.reload();
  }

}
