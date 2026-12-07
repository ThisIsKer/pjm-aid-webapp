import { DatePipe } from '@angular/common';
import { Component, ElementRef, computed, inject, output, signal, viewChild } from '@angular/core';
import { httpResource } from '@angular/common/http';
import { Api } from '../core/api';
import { I18n, TPipe } from '../core/i18n';
import type { CezanneJob, CezanneStatus, Project } from '../core/models';

const START_KEY = 'pjm.otStart';
const TAB_NAME = 'pjm-cezanne';
type BrowserKind = 'chrome' | 'edge' | 'firefox' | 'other';
const browserKind = (): BrowserKind => {
  const ua = navigator.userAgent;
  return /Edg\//.test(ua) ? 'edge' : /Firefox\//.test(ua) ? 'firefox' : /Chrome\//.test(ua) ? 'chrome' : 'other';
};
const PROJECT_KEY = 'pjm.otProject';
const HOURS = Array.from({ length: 12 }, (_, i) => i + 1);
const todayIso = () => new Date().toLocaleDateString('sv-SE');
const shiftDay = (iso: string, days: number) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d + days).toLocaleDateString('sv-SE');
};
const stored = (key: string, fallback: string) => {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
};
const store = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage not available */
  }
};
/** Same rule as the backend (cezanne.ts endTime): null when it would pass 23:59. */
const endTime = (start: string, hours: number): string | null => {
  const m = /^(\d\d):(\d\d)$/.exec(start);
  if (!m) return null;
  const end = +m[1]! * 60 + +m[2]! + hours * 60;
  return end > 23 * 60 + 59 ? null : `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
};
/** Same default note as the backend (cezanne.ts overtimeNote). */
const noteFor = (p: Project | undefined) => !p ? '' : p.client
  ? `Lavoro straordinario sul cliente ${p.client}, progetto "${p.name}"`
  : `Lavoro straordinario sul progetto "${p.name}"`;

/**
 * "Straordinario": files one Cezanne HR overtime request ("DDM Lavoro straordinario") for a day — date, hours, project
 * (which writes the note). The requests run in a Cezanne tab of this same browser (your signed-in session) through the
 * "PJM aid – Cezanne bridge" extension (tools/cezanne-extension, see docs/CEZANNE.md).
 * After a request is sent the date moves to the next day, so a series of days goes quickly.
 */
@Component({
  selector: 'app-overtime-dialog',
  imports: [DatePipe, TPipe],
  template: `
    <dialog #dlg class="dialog worklog-dialog overtime-dialog">
      <div class="dialog-head">
        <div>
          <h2>{{ 'ot.title' | t }}</h2>
          <div class="small muted">{{ 'ot.help' | t }}</div>
        </div>
      </div>
      <div class="dialog-body">
        @if (status(); as st) {
          @if (!st.templates) { <div class="error small">{{ 'ot.noTemplates' | t }}</div> }
          @if (st.extension) {
            <div class="small ot-ext"><span class="badge green">{{ 'ot.extOn' | t }}</span></div>
          } @else {
            <div class="note small">
              {{ 'ot.extOff' | t }}
              <details class="ot-install">
                <summary>{{ 'ot.install' | t: { b: browserName } }}</summary>
                <div>{{ ('ot.install.' + browser) | t }}</div>
              </details>
            </div>
          }
        }
        <div class="ot-form">
          <label>{{ 'ot.date' | t }}</label>
          <div class="ot-date">
            <button class="small" (click)="move(-1)" [disabled]="busy()" [title]="'ot.prev' | t">‹</button>
            <strong>{{ date() | date: 'EEEE d MMMM y' : undefined : i18n.locale() }}</strong>
            <button class="small" (click)="move(1)" [disabled]="busy()" [title]="'ot.next' | t">›</button>
            @if (date() !== today()) { <button class="small" (click)="setDate(today())" [disabled]="busy()">{{ 'ot.today' | t }}</button> }
            @if (weekend()) { <span class="badge amber">{{ 'ot.weekend' | t }}</span> }
          </div>

          <label>{{ 'ot.hours' | t }}</label>
          <div class="ot-hours">
            <select (change)="hours.set(+$any($event.target).value)" [disabled]="busy()">
              @for (h of hourOptions; track h) { <option [value]="h" [selected]="h === hours()" [disabled]="!endOf(h)">{{ h }}</option> }
            </select>
            <span class="small muted">{{ 'ot.from' | t }}</span>
            <input type="time" [value]="start()" (change)="setStart($any($event.target).value)" [disabled]="busy()" />
            <span class="small muted">{{ end() ? ('ot.to' | t: { e: end() }) : ('ot.tooLate' | t) }}</span>
          </div>

          <label>{{ 'ot.project' | t }}</label>
          <select (change)="setProject($any($event.target).value)" [disabled]="busy()">
            <option value="" [selected]="!projectId()">{{ 'ot.pickProject' | t }}</option>
            @for (p of projectList(); track p.id) {
              <option [value]="p.id" [selected]="p.id === projectId()">{{ p.client ? p.client + ' · ' : '' }}{{ p.name }}</option>
            }
          </select>

          <label>{{ 'ot.note' | t }}</label>
          <textarea rows="2" [value]="noteText()" (input)="note.set($any($event.target).value)" [disabled]="busy()"></textarea>

          <span></span>
          <label class="ot-check small"><input type="checkbox" [checked]="draft()" (change)="draft.set(!draft())" [disabled]="busy()" /> {{ 'ot.draft' | t }}</label>
        </div>

        @if (job(); as j) {
          @if (j.status === 'running') {
            <div class="note small">{{ ('ot.step.' + (j.step ?? 'browser')) | t }}</div>
          } @else if (j.status === 'error') {
            <div class="error small">{{ 'ot.failed' | t: { s: (('ot.step.' + (j.step ?? 'browser')) | t) } }} {{ j.error }}</div>
          }
        }
        @if (error()) { <div class="error small">{{ error() }}</div> }

        @if (dayEntries().length) {
          <div class="ot-done small">
            <div class="muted">{{ 'ot.already' | t }}</div>
            @for (e of dayEntries(); track e.id) {
              <div>
                <span class="badge" [class.green]="e.status === 'sent'" [class.amber]="e.status === 'draft'" [class.red]="e.status === 'failed'">
                  {{ ('ot.st.' + e.status) | t }}</span>
                {{ e.hours }}h {{ e.start }}–{{ e.end }} · {{ e.projectName }}
                @if (e.error) { <span class="muted" [title]="e.error"> · {{ e.error }}</span> }
              </div>
            }
          </div>
        }
      </div>
      <div class="dialog-actions wl-actions">
        <button class="small" (click)="openCezanne()" [disabled]="!status()?.templates" [title]="'ot.openHelp' | t">{{ 'ot.open' | t }}</button>
        <span class="spacer"></span>
        <button (click)="close()">{{ 'common.closeCap' | t }}</button>
        <button class="primary" (click)="submit()" [disabled]="busy() || !ready() || !projectId() || !end() || !noteText().trim()">
          {{ (draft() ? 'ot.submitDraft' : 'ot.submit') | t: { h: hours() } }}
        </button>
      </div>
    </dialog>
  `,
})
export class OvertimeDialog {
  private readonly api = inject(Api);
  protected readonly i18n = inject(I18n);
  private readonly dlg = viewChild.required<ElementRef<HTMLDialogElement>>('dlg');
  private readonly projects = httpResource<Project[]>(() => '/api/projects');
  /** Emitted after each request filed (sent or draft): the Straordinari calendar reloads. */
  readonly filed = output<void>();

  protected readonly hourOptions = HOURS;
  protected readonly today = signal(todayIso());
  protected readonly date = signal(todayIso());
  protected readonly hours = signal(1);
  protected readonly start = signal(stored(START_KEY, '18:00'));
  protected readonly projectId = signal(stored(PROJECT_KEY, ''));
  /** Hand-edited note; null = the default one of the project. */
  protected readonly note = signal<string | null>(null);
  protected readonly draft = signal(false);
  protected readonly status = signal<CezanneStatus | null>(null);
  protected readonly job = signal<CezanneJob | null>(null);
  protected readonly error = signal<string | null>(null);
  private poll: ReturnType<typeof setTimeout> | undefined;
  private watch: ReturnType<typeof setInterval> | undefined;
  protected readonly browser = browserKind();
  protected readonly browserName = { chrome: 'Chrome', edge: 'Edge', firefox: 'Firefox', other: 'browser' }[this.browser];

  protected readonly projectList = computed(() => [...(this.projects.value() ?? [])]
    .filter((p) => p.active)
    .sort((a, b) => `${a.client ?? ''} ${a.name}`.localeCompare(`${b.client ?? ''} ${b.name}`)));
  protected readonly noteText = computed(() => this.note() ?? noteFor(this.projectList().find((p) => p.id === this.projectId())));
  protected readonly end = computed(() => endTime(this.start(), this.hours()));
  protected readonly weekend = computed(() => [0, 6].includes(new Date(`${this.date()}T12:00:00`).getDay()));
  protected readonly busy = computed(() => this.job()?.status === 'running');
  protected readonly ready = computed(() => !!this.status()?.templates);
  protected readonly dayEntries = computed(() => (this.status()?.entries ?? []).filter((e) => e.date === this.date()));

  /** Opens on `date` (YYYY-MM-DD), or on the last day shown. */
  open(date?: string) {
    this.today.set(todayIso());
    if (date) this.date.set(date);
    this.error.set(null);
    this.dlg().nativeElement.showModal();
    void this.refresh(true);
    clearInterval(this.watch);
    this.watch = setInterval(() => { if (!this.busy()) void this.refresh(false); }, 5000);
  }

  close() {
    clearTimeout(this.poll);
    clearInterval(this.watch);
    this.dlg().nativeElement.close();
  }

  /**
   * Opens Cezanne in a new tab of this same browser (your signed-in session), or reuses the tab opened before.
   * The PJM bridge extension in that tab runs the requests.
   */
  protected openCezanne() {
    const url = this.status()?.templates?.startUrl;
    if (url) window.open(url, TAB_NAME);
  }

  protected endOf(h: number) {
    return endTime(this.start(), h);
  }

  protected move(days: number) {
    this.setDate(shiftDay(this.date(), days));
  }

  protected setDate(d: string) {
    this.date.set(d);
    void this.refresh(false);
  }

  protected setStart(v: string) {
    if (!/^\d\d:\d\d$/.test(v)) return;
    this.start.set(v);
    store(START_KEY, v);
  }

  protected setProject(id: string) {
    this.projectId.set(id);
    store(PROJECT_KEY, id);
    this.note.set(null);
  }

  protected async submit() {
    const end = this.end();
    if (!end || !this.projectId()) return;
    // No Cezanne tab connected: open it now, while the click still allows a new tab.
    if (!this.status()?.extension) this.openCezanne();
    await this.startJob(() => this.api.fileOvertime({
      date: this.date(), hours: this.hours(), start: this.start(), projectId: this.projectId(), note: this.noteText().trim(), draft: this.draft(),
    }));
  }

  private async startJob(run: () => Promise<CezanneJob>) {
    this.error.set(null);
    try {
      this.job.set(await run());
      this.follow();
    } catch (err: any) {
      this.error.set(err?.error?.error ?? String(err));
    }
  }

  /** Polls the running job; when a request was sent, reloads the day and moves on to the next one. */
  private follow() {
    clearTimeout(this.poll);
    this.poll = setTimeout(async () => {
      try {
        const j = await this.api.cezanneJob();
        this.job.set(j);
        if (j?.status === 'running') return this.follow();
        if (j?.status === 'ok') this.filed.emit();
        if (j?.status === 'ok' && j.entry?.status === 'sent' && j.entry.date === this.date()) {
          await this.refresh(false);
          this.move(1);
        } else {
          await this.refresh(false);
        }
      } catch (err: any) {
        this.error.set(err?.error?.error ?? String(err));
      }
    }, 1500);
  }

  private async refresh(withJob: boolean) {
    try {
      const st = await this.api.cezanneStatus(this.date());
      this.status.set(st);
      if (withJob) {
        this.job.set(st.job?.status === 'running' ? st.job : null);
        if (st.job?.status === 'running') this.follow();
      }
    } catch (err: any) {
      this.error.set(err?.error?.error ?? String(err));
    }
  }
}
