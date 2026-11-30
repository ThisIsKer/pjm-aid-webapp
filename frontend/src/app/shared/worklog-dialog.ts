import { DatePipe } from '@angular/common';
import { Component, ElementRef, computed, inject, output, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Api } from '../core/api';
import { I18n, TPipe } from '../core/i18n';
import type { WorklogProposal } from '../core/models';

type Scope = 'day' | 'week';
interface Row {
  id: string; date: string; key: string; title: string; project: string | null; url: string | null;
  planned: number | null; logged: number | null; include: boolean; hours: number; comment: string;
  result?: { ok: boolean; error?: string };
}
interface DayGroup { date: string; availableHours: number; meetingHours: number; loggedDayHours: number | null; rows: Row[] }

const SCOPE_KEY = 'pjm.wlScope';
const todayIso = () => new Date().toLocaleDateString('sv-SE');
const done = (r: Row) => !!r.result?.ok;
const sum = (rows: Row[]) => Math.round(rows.reduce((n, r) => n + r.hours, 0) * 100) / 100;

/**
 * "Jira work log": the Jira activities of a day — or of a whole week (Monday–Friday) — with the planned hours,
 * net of what is already logged. Adjust, (de)select single rows, a day or everything, and log in one click.
 */
@Component({
  selector: 'app-worklog-dialog',
  imports: [DatePipe, RouterLink, TPipe],
  template: `
    <dialog #dlg class="dialog worklog-dialog">
      <div class="dialog-head">
        <div>
          <h2>{{ 'wl.title' | t }}</h2>
          <div class="small muted">{{ 'wl.help' | t }}</div>
        </div>
        <div class="wl-pick">
          <div class="segmented mini">
            <button [class.on]="scope() === 'day'" (click)="setScope('day')">{{ 'week.day' | t }}</button>
            <button [class.on]="scope() === 'week'" (click)="setScope('week')">{{ 'week.week' | t }}</button>
          </div>
          <input type="date" [value]="date()" (change)="load($any($event.target).value)" />
        </div>
      </div>
      <div class="dialog-body">
        @if (loading()) { <div class="empty">…</div> }
        @else if (data(); as d) {
          @if (!d.connected) {
            <div class="note small">{{ 'wl.noToken' | t }} <a routerLink="/settings" (click)="close()">{{ 'wl.toSettings' | t }}</a></div>
          } @else {
            <div class="small muted wl-via">
              {{ (d.via === 'tempo' ? 'wl.viaTempo' : 'wl.viaJira') | t }}
              @if (d.scope === 'week') {
                · {{ 'wl.weekRange' | t: { a: (d.from | date: 'EEE d/MM' : undefined : i18n.locale()), b: (d.to | date: 'EEE d/MM' : undefined : i18n.locale()) } }}
              } @else if (d.days[0]?.loggedDayHours !== null) {
                · {{ 'wl.loggedDay' | t: { h: d.days[0]?.loggedDayHours } }}
              }
              @if (d.via === 'jira') { · <a routerLink="/settings" (click)="close()">{{ 'wl.addTempo' | t }}</a> }
            </div>
          }
          @if (d.warning) { <div class="error small">{{ d.warning }}</div> }
          @if (rows().length) {
            <div class="wl-bulk small">
              <button class="small" (click)="selectAll(true)" [disabled]="!selectable().length">{{ 'wl.selectAll' | t }}</button>
              <button class="small" (click)="selectAll(false)" [disabled]="!selectable().length">{{ 'wl.selectNone' | t }}</button>
              <span class="muted">{{ 'wl.selected' | t: { n: toLog().length, m: selectable().length } }}</span>
            </div>
            <table class="worklog-table">
              <thead><tr>
                <th><input type="checkbox" [checked]="allOn()" [indeterminate]="someOn() && !allOn()" (change)="selectAll(!allOn())"
                  [disabled]="!selectable().length" [title]="'wl.selectAll' | t" /></th>
                <th>{{ 'wl.activity' | t }}</th><th class="num">{{ 'wl.planned' | t }}</th><th class="num">{{ 'wl.logged' | t }}</th>
                <th class="num">{{ 'wl.hours' | t }}</th><th>{{ 'wl.comment' | t }}</th><th></th>
              </tr></thead>
              @for (g of groups(); track g.date) {
                <tbody>
                  @if (d.scope === 'week') {
                    <tr class="wl-day">
                      <td><input type="checkbox" [checked]="dayOn(g)" [indeterminate]="daySome(g) && !dayOn(g)" (change)="selectDay(g, !dayOn(g))"
                        [disabled]="!daySelectable(g).length" /></td>
                      <td colspan="6">
                        <strong>{{ g.date | date: 'EEEE d/MM' : undefined : i18n.locale() }}</strong>
                        <span class="small" [class.wl-over]="dayTotal(g) + (g.loggedDayHours ?? 0) > g.availableHours">
                          · {{ 'wl.dayTotal' | t: { h: dayTotal(g), a: g.availableHours } }}
                          @if (g.loggedDayHours) { · {{ 'wl.loggedDay' | t: { h: g.loggedDayHours } }} }
                        </span>
                      </td>
                    </tr>
                  }
                  @for (r of g.rows; track r.id) {
                    <tr [class.muted]="!r.include">
                      <td><input type="checkbox" [checked]="r.include" (change)="patch(r.id, { include: !r.include })" [disabled]="isDone(r)" /></td>
                      <td>
                        @if (r.url) { <a [href]="r.url" target="_blank">{{ r.key }}</a> } @else { {{ r.key }} } · {{ r.title }}
                        <div class="small muted">{{ r.project }}</div>
                      </td>
                      <td class="num small">{{ r.planned ?? '—' }}</td>
                      <td class="num small">{{ r.logged === null ? '—' : r.logged }}</td>
                      <td class="num"><input type="number" class="wl-hours" min="0" max="24" step="0.25" [value]="r.hours"
                        [disabled]="!r.include || isDone(r)" (input)="patch(r.id, { hours: +$any($event.target).value || 0 })" /></td>
                      <td><input class="wl-comment" [value]="r.comment" [placeholder]="'wl.commentPh' | t" [disabled]="!r.include || isDone(r)"
                        (input)="patch(r.id, { comment: $any($event.target).value })" /></td>
                      <td class="small">
                        @if (r.result; as res) {
                          @if (res.ok) { <span class="badge green">✓</span> } @else { <span class="badge red" [title]="res.error ?? ''">{{ 'wl.failed' | t }}</span> }
                        }
                      </td>
                    </tr>
                  }
                  @if (!g.rows.length) {
                    <tr><td></td><td colspan="6" class="small muted">{{ 'wl.none' | t }}</td></tr>
                  }
                </tbody>
              }
            </table>
            <div class="wl-total small" [class.over]="total() > available()">
              {{ 'wl.total' | t: { h: total(), a: available(), m: meetings() } }}
            </div>
          } @else {
            <div class="empty">{{ (d.scope === 'week' ? 'wl.noneWeek' : 'wl.none') | t }}</div>
          }
        }
        @if (error()) { <div class="error small">{{ error() }}</div> }
      </div>
      <div class="dialog-actions wl-actions">
        <button (click)="close()">{{ 'common.closeCap' | t }}</button>
        <button class="primary" (click)="submit()" [disabled]="busy() || !data()?.connected || !toLog().length">
          {{ 'wl.submit' | t: { h: total() } }}
        </button>
      </div>
    </dialog>
  `,
})
export class WorklogDialog {
  private readonly api = inject(Api);
  protected readonly i18n = inject(I18n);
  readonly logged = output<void>();
  protected readonly scope = signal<Scope>(WorklogDialog.storedScope());
  protected readonly date = signal(todayIso());
  protected readonly data = signal<WorklogProposal | null>(null);
  protected readonly rows = signal<Row[]>([]);
  protected readonly loading = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  private readonly dlg = viewChild.required<ElementRef<HTMLDialogElement>>('dlg');

  protected readonly groups = computed<DayGroup[]>(() => {
    const rows = this.rows();
    return (this.data()?.days ?? []).map((d) => ({
      date: d.date, availableHours: d.availableHours, meetingHours: d.meetingHours, loggedDayHours: d.loggedDayHours,
      rows: rows.filter((r) => r.date === d.date),
    }));
  });
  protected readonly selectable = computed(() => this.rows().filter((r) => !done(r)));
  protected readonly toLog = computed(() => this.rows().filter((r) => r.include && r.hours > 0 && !done(r)));
  protected readonly allOn = computed(() => this.selectable().length > 0 && this.selectable().every((r) => r.include));
  protected readonly someOn = computed(() => this.selectable().some((r) => r.include));
  protected readonly total = computed(() => sum(this.toLog()));
  protected readonly available = computed(() => (this.data()?.days ?? [])
    .reduce((n, d) => n + Math.max(0, d.availableHours - (d.loggedDayHours ?? 0)), 0));
  protected readonly meetings = computed(() => (this.data()?.days ?? []).reduce((n, d) => n + d.meetingHours, 0));

  private static storedScope(): Scope {
    try {
      return localStorage.getItem(SCOPE_KEY) === 'week' ? 'week' : 'day';
    } catch {
      return 'day';
    }
  }

  /** Opens the dialog on today, in the given scope (or the last one used). */
  open(scope?: Scope) {
    if (scope) this.scope.set(scope);
    this.dlg().nativeElement.showModal();
    void this.load(todayIso());
  }

  close() {
    this.dlg().nativeElement.close();
  }

  protected setScope(scope: Scope) {
    if (scope === this.scope()) return;
    this.scope.set(scope);
    try {
      localStorage.setItem(SCOPE_KEY, scope);
    } catch {
      /* storage not available */
    }
    void this.load(this.date());
  }

  protected async load(date: string) {
    this.date.set(date);
    this.loading.set(true);
    this.error.set(null);
    try {
      const d = await this.api.worklogProposal(date, this.scope());
      this.data.set(d);
      this.rows.set(d.days.flatMap((day) => day.items.map((i) => ({
        id: `${day.date}|${i.key}`, date: day.date, key: i.key, title: i.title, project: i.project, url: i.url,
        planned: i.plannedHours, logged: i.loggedHours, include: i.proposedHours > 0, hours: i.proposedHours, comment: '',
      }))));
    } catch (err: any) {
      this.data.set(null);
      this.rows.set([]);
      this.error.set(err?.error?.error ?? String(err));
    } finally {
      this.loading.set(false);
    }
  }

  protected isDone(r: Row) {
    return done(r);
  }

  protected patch(id: string, change: Partial<Row>) {
    this.rows.update((rows) => rows.map((r) => (r.id === id ? { ...r, ...change } : r)));
  }

  /** Select / deselect every row not logged yet (hours are kept, so re-selecting restores them). */
  protected selectAll(on: boolean) {
    this.rows.update((rows) => rows.map((r) => (done(r) ? r : { ...r, include: on })));
  }

  protected daySelectable(g: DayGroup) {
    return g.rows.filter((r) => !done(r));
  }

  protected dayOn(g: DayGroup) {
    const rows = this.daySelectable(g);
    return rows.length > 0 && rows.every((r) => r.include);
  }

  protected daySome(g: DayGroup) {
    return this.daySelectable(g).some((r) => r.include);
  }

  protected selectDay(g: DayGroup, on: boolean) {
    this.rows.update((rows) => rows.map((r) => (r.date === g.date && !done(r) ? { ...r, include: on } : r)));
  }

  protected dayTotal(g: DayGroup) {
    return sum(g.rows.filter((r) => r.include && r.hours > 0 && !done(r)));
  }

  protected async submit() {
    const entries = this.toLog().map((r) => ({ key: r.key, date: r.date, hours: r.hours, comment: r.comment || undefined }));
    if (!entries.length) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const res = await this.api.logWork(this.date(), entries);
      this.rows.update((rows) => rows.map((r) => {
        const out = res.results.find((x) => x.key === r.key && x.date === r.date);
        return out && r.include && !done(r)
          ? { ...r, result: { ok: out.ok, error: out.error }, logged: out.ok ? (r.logged ?? 0) + r.hours : r.logged }
          : r;
      }));
      if (res.results.some((r) => r.ok)) this.logged.emit();
    } catch (err: any) {
      this.error.set(err?.error?.error ?? String(err));
    } finally {
      this.busy.set(false);
    }
  }
}
