import { DatePipe } from '@angular/common';
import { httpResource } from '@angular/common/http';
import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { I18n, TPipe } from '../../core/i18n';
import type { UatGoLiveData, UatGoLivePeriod } from '../../core/models';

interface Bar { p: UatGoLivePeriod; left: number; width: number; from: string; to: string; cutStart: boolean; cutEnd: boolean }
interface Row { projectId: string; name: string; bars: Bar[]; first: string }

const iso = (d: Date) => d.toLocaleDateString('sv-SE');
const parse = (s: string) => { const [y, m, d] = s.split('-').map(Number) as [number, number, number]; return new Date(y, m - 1, d); };
const DAY = 86_400_000;
const days = (a: string, b: string) => Math.round((parse(b).getTime() - parse(a).getTime()) / DAY);
const monthStart = (s: string, n = 0) => { const d = parse(s); return iso(new Date(d.getFullYear(), d.getMonth() + n, 1)); };

/**
 * Calendario UAT / go-live: one row per active project with its UAT and Live phases (Jira + manual deadlines)
 * as bars on a timeline of a few months. Click a bar for its Jira issue, a project name for the project page.
 */
@Component({
  selector: 'app-uat-golive',
  imports: [DatePipe, TPipe, RouterLink],
  template: `
    <header class="page-head"><h1>{{ 'ug.title' | t }}</h1></header>
    <p class="muted small">{{ 'ug.help' | t }}</p>

    <div class="card ug">
      <div class="ug-head">
        <div class="otc-nav">
          <button class="small" (click)="move(-1)">‹</button>
          <strong>{{ start() | date: 'MMM y' : undefined : i18n.locale() }} – {{ lastMonth() | date: 'MMM y' : undefined : i18n.locale() }}</strong>
          <button class="small" (click)="move(1)">›</button>
          @if (start() !== defaultStart()) { <button class="small" (click)="start.set(defaultStart())">{{ 'ot.today' | t }}</button> }
        </div>
        <div class="ug-filters small">
          <select (change)="span.set(+$any($event.target).value)">
            @for (n of [3, 6, 12]; track n) { <option [value]="n" [selected]="n === span()">{{ 'ug.months' | t: { n } }}</option> }
          </select>
          <label><input type="checkbox" [checked]="showUat()" (change)="showUat.set(!showUat())" /> <span class="ug-key uat"></span> UAT</label>
          <label><input type="checkbox" [checked]="showLive()" (change)="showLive.set(!showLive())" /> <span class="ug-key live"></span> Go-live</label>
          <label><input type="checkbox" [checked]="showDone()" (change)="showDone.set(!showDone())" /> {{ 'ug.showDone' | t }}</label>
        </div>
      </div>

      @if (data.isLoading() && !data.hasValue()) { <p class="muted small">…</p> }
      @else if (!rows().length) { <p class="muted small">{{ 'ug.none' | t }}</p> }
      @else {
        <div class="ug-grid">
          <div class="ug-label"></div>
          <div class="ug-track ug-months">
            @for (m of months(); track m.start) {
              <div class="ug-month small muted" [style.left.%]="m.left" [style.width.%]="m.width">{{ m.start | date: 'MMMM y' : undefined : i18n.locale() }}</div>
            }
          </div>
          @for (r of rows(); track r.projectId) {
            <a class="ug-label" [routerLink]="['/projects', r.projectId]" [title]="r.name">{{ r.name }}</a>
            <div class="ug-track">
              @for (m of months(); track m.start) { <div class="ug-sep" [style.left.%]="m.left"></div> }
              @if (todayPos(); as tp) { <div class="ug-today" [style.left.%]="tp"></div> }
              @for (b of r.bars; track b.p.id) {
                <a class="ug-bar" [class.uat]="b.p.phase === 'UAT'" [class.live]="b.p.phase === 'Live'" [class.done]="b.p.state === 'done'"
                  [class.late]="b.p.flags.includes('overdue')" [class.cut-s]="b.cutStart" [class.cut-e]="b.cutEnd"
                  [style.left.%]="b.left" [style.width.%]="b.width" [attr.href]="b.p.url" target="_blank"
                  [title]="tip(b)">{{ b.p.phase === 'UAT' ? 'UAT' : 'Go-live' }}</a>
              }
            </div>
          }
        </div>
        <div class="ug-legend small muted">
          <span class="ug-key uat"></span> UAT <span class="ug-key live"></span> Go-live
          <span class="ug-key late"></span> {{ 'ug.late' | t }} <span class="ug-key done"></span> {{ 'ug.done' | t }}
          <span class="ug-key today"></span> {{ 'ot.today' | t }}
        </div>
      }
    </div>

    @if (undated().length) {
      <div class="card ug-undated">
        <h2>{{ 'ug.undated' | t: { n: undated().length } }}</h2>
        <ul class="small">
          @for (p of undated(); track p.id) {
            <li><strong>{{ p.projectName }}</strong> · {{ p.phase === 'UAT' ? 'UAT' : 'Go-live' }} ·
              @if (p.url) { <a [href]="p.url" target="_blank">{{ p.title }}</a> } @else { {{ p.title }} }</li>
          }
        </ul>
      </div>
    }
  `,
})
export class UatGoLivePage {
  protected readonly i18n = inject(I18n);
  protected readonly data = httpResource<UatGoLiveData>(() => '/api/uat-golive');

  protected readonly showUat = signal(true);
  protected readonly showLive = signal(true);
  protected readonly showDone = signal(false);
  protected readonly span = signal(6);
  private readonly today = computed(() => this.data.value()?.today ?? iso(new Date()));
  /** Default window: from last month. */
  protected readonly defaultStart = computed(() => monthStart(this.today(), -1));
  protected readonly start = signal(monthStart(iso(new Date()), -1));
  protected readonly end = computed(() => monthStart(this.start(), this.span()));
  protected readonly lastMonth = computed(() => monthStart(this.start(), this.span() - 1));
  private readonly total = computed(() => days(this.start(), this.end()));

  protected readonly months = computed(() => Array.from({ length: this.span() }, (_, i) => {
    const s = monthStart(this.start(), i), e = monthStart(this.start(), i + 1);
    return { start: s, left: this.pct(days(this.start(), s)), width: this.pct(days(s, e)) };
  }));

  protected readonly todayPos = computed(() => {
    const t = this.today();
    return t >= this.start() && t < this.end() ? this.pct(days(this.start(), t) + 0.5) : null;
  });

  private readonly visible = computed(() => (this.data.value()?.periods ?? []).filter((p) =>
    (p.phase === 'UAT' ? this.showUat() : this.showLive()) && (this.showDone() || p.state !== 'done')));

  protected readonly undated = computed(() => this.visible().filter((p) => !p.startDate && !p.dueDate));

  protected readonly rows = computed<Row[]>(() => {
    const s = this.start(), e = this.end(), byProject = new Map<string, Row>();
    for (const p of this.visible()) {
      const from = p.startDate ?? p.dueDate, to = p.dueDate ?? p.startDate;
      if (!from || !to || to < s || from >= e) continue;
      const a = from < s ? s : from, b = to >= e ? iso(new Date(parse(e).getTime() - DAY)) : to;
      const bar: Bar = { p, from, to, left: this.pct(days(s, a)), width: Math.max(this.pct(days(a, b) + 1), 0.6), cutStart: from < s, cutEnd: to >= e };
      const row = byProject.get(p.projectId) ?? { projectId: p.projectId, name: p.projectName ?? p.projectId, bars: [], first: from };
      row.bars.push(bar);
      if (from < row.first) row.first = from;
      byProject.set(p.projectId, row);
    }
    return [...byProject.values()].sort((x, y) => x.first.localeCompare(y.first) || x.name.localeCompare(y.name));
  });

  protected move(n: number) { this.start.set(monthStart(this.start(), n)); }
  private pct(d: number) { return (d / this.total()) * 100; }
  protected tip(b: Bar) {
    const f = (s: string) => parse(s).toLocaleDateString(this.i18n.locale());
    return [b.p.title, `${f(b.from)} → ${f(b.to)}`, b.p.status, b.p.assignee].filter(Boolean).join('\n');
  }
}
