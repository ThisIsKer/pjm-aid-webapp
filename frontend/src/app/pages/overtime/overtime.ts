import { DatePipe } from '@angular/common';
import { Component, DestroyRef, computed, inject, signal, viewChild } from '@angular/core';
import { Api } from '../../core/api';
import { I18n, TPipe } from '../../core/i18n';
import type { CezanneEvent, OvertimeEntry, OvertimeMonth } from '../../core/models';
import { OvertimeDialog } from '../../shared/overtime-dialog';

interface DayCell {
  date: string; day: number; weekend: boolean; today: boolean;
  overtime: CezanneEvent[]; others: string[];
  /** Filed from the app but not (yet) in the Cezanne list; failed attempts of the day. */
  local: OvertimeEntry[]; failed: OvertimeEntry[];
  hours: number;
}

const iso = (d: Date) => d.toLocaleDateString('sv-SE');
const thisMonth = () => iso(new Date()).slice(0, 7);
const shiftMonth = (m: string, n: number) => {
  const [y, mo] = m.split('-').map(Number) as [number, number];
  return iso(new Date(y, mo - 1 + n, 1)).slice(0, 7);
};
/** Cancelled / deleted requests do not count as "the day has a request". */
const active = (e: CezanneEvent) => !e.hidden && e.status !== 'DEL';
const shortType = (t: string) => t.replace(/^DDM\s+/i, '').replace(/\s*\(.*\)$/, '');

/**
 * Straordinari: the Cezanne overtime requests ("DDM Lavoro straordinario") in a month calendar, with the hours of each day.
 * A day without a request opens the overtime dialog on that day; a day with one shows its detail (status, approver,
 * history, times filed from the app). Data: the Cezanne "Assenze" list read through the connected Cezanne tab and cached.
 */
@Component({
  selector: 'app-overtime',
  imports: [DatePipe, TPipe, OvertimeDialog],
  template: `
    <header class="page-head">
      <h1>{{ 'otc.title' | t }}</h1>
      <div class="meta">
        @if (data(); as d) {
          @if (d.fetchedAt) { <span>{{ 'otc.fetched' | t: { t: (d.fetchedAt | date: 'd/MM HH:mm') } }}</span> }
          @if (d.extension) {
            <button class="small" (click)="refresh()" [disabled]="refreshing() || !d.listAvailable">{{ (refreshing() ? 'otc.refreshing' : 'otc.refresh') | t }}</button>
          } @else {
            <button class="small" (click)="openCezanne()" [title]="'ot.openHelp' | t">{{ 'ot.open' | t }}</button>
          }
        }
      </div>
    </header>
    <p class="muted small">{{ 'otc.help' | t }}</p>
    @if (data(); as d) {
      @if (!d.listAvailable) { <div class="note small">{{ 'otc.noList' | t }}</div> }
      @else if (!d.extension && !d.fetchedAt) { <div class="note small">{{ 'otc.noData' | t }}</div> }
    }
    @if (error()) { <div class="error small">{{ error() }}</div> }

    <div class="card otc">
      <div class="otc-head">
        <div class="otc-nav">
          <button class="small" (click)="setMonth(shift(-1))">‹</button>
          <strong>{{ month() + '-01' | date: 'MMMM y' : undefined : i18n.locale() }}</strong>
          <button class="small" (click)="setMonth(shift(1))">›</button>
          @if (month() !== currentMonth) { <button class="small" (click)="setMonth(currentMonth)">{{ 'ot.today' | t }}</button> }
        </div>
        <div class="small muted">{{ 'otc.total' | t: { h: totals().hours, a: totals().approved, p: totals().pending } }}</div>
      </div>
      <div class="otc-grid">
        @for (w of weekdays(); track $index) { <div class="otc-wd small muted">{{ w }}</div> }
        @for (c of cells(); track $index) {
          @if (c) {
            <button class="otc-day" [class.weekend]="c.weekend" [class.today]="c.today" [class.sel]="selected() === c.date"
              [class.has]="c.overtime.length || c.local.length" (click)="pick(c)">
              <span class="otc-num">{{ c.day }}</span>
              @for (e of c.overtime; track e.guid) {
                <span class="otc-h" [class]="'st-' + e.status" [title]="e.statusText">{{ e.hours ?? '?' }}h</span>
              }
              @for (l of c.local; track l.id) {
                <span class="otc-h st-local" [title]="'otc.localHint' | t">{{ l.hours }}h</span>
              }
              @if (c.failed.length && !c.overtime.length) { <span class="otc-fail" [title]="c.failed[0]!.error ?? ''">!</span> }
              @for (o of c.others; track o) { <span class="otc-other small">{{ o }}</span> }
            </button>
          } @else {
            <div class="otc-day empty"></div>
          }
        }
      </div>
      <div class="otc-legend small muted">
        <span class="otc-h st-A">A</span> {{ 'otc.lg.approved' | t }}
        <span class="otc-h st-AP">AP</span> {{ 'otc.lg.pending' | t }}
        <span class="otc-h st-R">R</span> {{ 'otc.lg.draft' | t }}
        <span class="otc-h st-local">…</span> {{ 'otc.lg.local' | t }}
      </div>
    </div>

    @if (selectedCell(); as c) {
      <div class="card otc-detail">
        <div class="card-head">
          <h2>{{ c.date | date: 'EEEE d MMMM y' : undefined : i18n.locale() }}</h2>
          <div class="head-right">
            <button class="small" (click)="newRequest(c.date)">{{ 'otc.newOther' | t }}</button>
            <button class="small" (click)="selected.set(null)">{{ 'common.closeCap' | t }}</button>
          </div>
        </div>
        @for (e of c.overtime; track e.guid) {
          <div class="otc-ev">
            <div>
              <span class="otc-h" [class]="'st-' + e.status">{{ e.hours ?? '?' }}h</span>
              <strong>{{ e.statusText }}</strong>
              @if (timesOf(e); as tm) { · {{ tm }} }
              @if (e.reason) { · {{ e.reason }} }
            </div>
            @if (e.comment) { <div class="small">{{ e.comment }}</div> }
            <div class="small muted">
              @if (e.approver) { {{ 'otc.approver' | t: { n: e.approver } }} · }
              @if (e.submitted) { {{ 'otc.submitted' | t: { d: (e.submitted | date: 'd/MM/y') } }} }
              @if (e.replied) { · {{ 'otc.replied' | t: { d: (e.replied | date: 'd/MM/y') } }} }
            </div>
            @if (e.history.length) {
              <details class="small">
                <summary>{{ 'otc.history' | t }}</summary>
                <ul class="otc-hist">
                  @for (h of e.history; track $index) { <li>{{ h.at | date: 'd/MM HH:mm' }} · {{ h.status }}@if (h.by) { · {{ h.by }}}</li> }
                </ul>
              </details>
            }
          </div>
        }
        @for (l of c.local; track l.id) {
          <div class="otc-ev">
            <div><span class="otc-h st-local">{{ l.hours }}h</span> <strong>{{ ('ot.st.' + l.status) | t }}</strong> · {{ l.start }}–{{ l.end }} · {{ l.projectName }}</div>
            <div class="small">{{ l.note }}</div>
            <div class="small muted">{{ 'otc.localHint' | t }}</div>
          </div>
        }
        @for (l of c.failed; track l.id) {
          <div class="otc-ev small"><span class="badge red">{{ 'ot.st.failed' | t }}</span> {{ l.at | date: 'd/MM HH:mm' }} · {{ l.error }}</div>
        }
        @if (data()?.pageUrl; as url) { <a class="small" [href]="url" target="pjm-cezanne">{{ 'otc.openList' | t }}</a> }
      </div>
    }

    <app-overtime-dialog (filed)="load()" />
  `,
})
export class OvertimePage {
  private readonly api = inject(Api);
  protected readonly i18n = inject(I18n);
  protected readonly currentMonth = thisMonth();
  protected readonly month = signal(thisMonth());
  protected readonly data = signal<OvertimeMonth | null>(null);
  protected readonly selected = signal<string | null>(null);
  protected readonly refreshing = signal(false);
  protected readonly error = signal<string | null>(null);
  private readonly dialog = viewChild.required(OvertimeDialog);

  protected readonly weekdays = computed(() => {
    const monday = new Date(2024, 0, 1); // a Monday
    return Array.from({ length: 7 }, (_, i) =>
      new Date(monday.getFullYear(), 0, 1 + i).toLocaleDateString(this.i18n.locale(), { weekday: 'short' }));
  });

  protected readonly cells = computed<(DayCell | null)[]>(() => {
    const [y, m] = this.month().split('-').map(Number) as [number, number];
    const d = this.data();
    const events = (d?.events ?? []).filter(active);
    const known = new Set(events.map((e) => e.workflowId).filter(Boolean));
    const today = iso(new Date());
    const days = new Date(y, m, 0).getDate();
    const lead = (new Date(y, m - 1, 1).getDay() + 6) % 7; // Monday first
    const out: (DayCell | null)[] = Array.from({ length: lead }, () => null);
    for (let n = 1; n <= days; n++) {
      const date = iso(new Date(y, m - 1, n));
      const overtime = events.filter((e) => e.overtime && e.from === date);
      const log = (d?.log ?? []).filter((l) => l.date === date);
      out.push({
        date, day: n, today: date === today, weekend: [0, 6].includes(new Date(y, m - 1, n).getDay()),
        overtime,
        others: [...new Set(events.filter((e) => !e.overtime && e.from <= date && e.to >= date).map((e) => shortType(e.type)))],
        local: log.filter((l) => l.status !== 'failed' && (!l.instanceGuid || !known.has(l.instanceGuid))),
        failed: log.filter((l) => l.status === 'failed'),
        hours: overtime.reduce((s, e) => s + (e.hours ?? 0), 0),
      });
    }
    return out;
  });

  protected readonly selectedCell = computed(() => this.cells().find((c) => c?.date === this.selected()) ?? null);

  protected readonly totals = computed(() => {
    const ev = (this.data()?.events ?? []).filter((e) => active(e) && e.overtime && e.from.startsWith(this.month()));
    return {
      hours: ev.reduce((s, e) => s + (e.hours ?? 0), 0),
      approved: ev.filter((e) => e.status === 'A').length,
      pending: ev.filter((e) => e.status === 'AP').length,
    };
  });

  constructor() {
    void this.load();
    // keeps the "Cezanne tab connected" state current
    const timer = setInterval(() => void this.load(), 15_000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  protected shift(n: number) {
    return shiftMonth(this.month(), n);
  }

  protected setMonth(m: string) {
    this.month.set(m);
    this.selected.set(null);
    void this.load();
  }

  async load() {
    try {
      this.data.set(await this.api.overtimeMonth(this.month()));
    } catch (err: any) {
      this.error.set(err?.error?.error ?? String(err));
    }
  }

  protected async refresh() {
    this.refreshing.set(true);
    this.error.set(null);
    try {
      await this.api.refreshCezanne();
      await this.load();
    } catch (err: any) {
      this.error.set(err?.error?.error ?? String(err));
    } finally {
      this.refreshing.set(false);
    }
  }

  protected openCezanne() {
    const url = this.data()?.pageUrl;
    if (url) window.open(url, 'pjm-cezanne');
  }

  /** A day with a request shows its detail; an empty day opens the overtime dialog on it. */
  protected pick(c: DayCell) {
    if (c.overtime.length || c.local.length || c.failed.length) this.selected.set(c.date);
    else this.newRequest(c.date);
  }

  protected newRequest(date: string) {
    this.selected.set(null);
    this.dialog().open(date);
  }

  /** Start–end times, known when the request was filed from the app. */
  protected timesOf(e: CezanneEvent) {
    const l = this.data()?.log.find((x) => x.instanceGuid && x.instanceGuid === e.workflowId);
    return l ? `${l.start}–${l.end}` : null;
  }
}
