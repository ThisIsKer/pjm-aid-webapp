import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { httpResource } from '@angular/common/http';
import { Api } from '../../core/api';
import { I18n, TPipe } from '../../core/i18n';
import type { MinuteDoc, MinuteJob, MinuteLang, MinuteRow, MinutesList } from '../../core/models';

const DAYS_KEY = 'pjm.minutesDays';
function stored(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function store(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* session only */ }
}

/**
 * Meeting minutes: the voice recordings that fall in a calendar meeting, newest first. "Create minute" runs the
 * pjm-minutes skill (light model) which writes the minute in Italian and English; the IT / EN switch on each row
 * chooses which one is shown.
 */
@Component({
  selector: 'app-minutes',
  imports: [DatePipe, TPipe],
  template: `
    <header class="page-head">
      <h1>{{ 'min.title' | t }}</h1>
      <div class="meta">
        @if (list.value(); as l) { <span class="small" [title]="'min.modelHelp' | t">{{ 'min.model' | t: { m: l.model, e: l.effort } }}</span> }
        <select class="small" [value]="days()" (change)="setDays(+$any($event.target).value)">
          @for (n of [7, 14, 30, 90]; track n) { <option [value]="n" [selected]="n === days()">{{ 'min.lastDays' | t: { n } }}</option> }
        </select>
      </div>
    </header>
    <p class="muted small">{{ 'min.help' | t }}</p>
    @if (error()) { <div class="card warn small">{{ error() }}</div> }

    <div class="minutes-list">
      @for (r of list.value()?.rows ?? []; track r.id) {
        <div class="voice-disc card">
          <div class="voice-disc-head">
            <span class="time small">
              <div>{{ r.date | date: 'EEE d MMM' : undefined : i18n.locale() }}</div>
              <div class="muted">{{ r.from.slice(0, 5) }}–{{ r.to.slice(0, 5) }}</div>
            </span>
            <div class="what">
              <div>
                @if (r.meeting.webLink) { <a [href]="r.meeting.webLink" target="_blank">{{ r.meeting.subject }}</a> } @else { {{ r.meeting.subject }} }
                @if (r.minutes.it || r.minutes.en) { <span class="badge green">{{ 'min.done' | t }}</span> }
              </div>
              <div class="small muted">
                {{ r.meeting.start | date: 'HH:mm' : undefined : i18n.locale() }}–{{ r.meeting.end | date: 'HH:mm' : undefined : i18n.locale() }}
                · {{ r.meeting.organizerName }} · {{ 'voice.attendees' | t: { n: r.meeting.attendees.length } }}
                @if (r.meeting.client) { · {{ r.meeting.client }} }
                · {{ 'min.lines' | t: { n: r.lines } }}
              </div>
            </div>
          </div>
          <div class="voice-disc-actions small">
            @if (r.minutes.it || r.minutes.en) {
              <button class="link" (click)="toggleOpen(r.id)">{{ (open().has(r.id) ? 'min.hide' : 'min.show') | t }}</button>
            }
            <span class="spacer"></span>
            <div class="segmented mini" role="group" [attr.aria-label]="'min.lang' | t">
              @for (l of langs; track l) {
                <button [class.on]="langOf(r.id) === l" (click)="setLang(r.id, l)" [attr.aria-pressed]="langOf(r.id) === l">{{ l.toUpperCase() }}</button>
              }
            </div>
            @if (busyRow() === r.id) {
              <span><span class="spinner" aria-hidden="true"></span> {{ stepLabel() }}</span>
            } @else {
              <button class="small" [class.primary]="!r.minutes.it && !r.minutes.en" (click)="create(r)" [disabled]="running()"
                [title]="'min.createHelp' | t">{{ (r.minutes.it || r.minutes.en ? 'min.recreate' : 'min.create') | t }}</button>
            }
          </div>
          @if (open().has(r.id)) {
            @if (shown(r); as m) {
              <div class="voice-summary">
                <div class="small muted">{{ m.title }} · {{ 'min.written' | t: { t: (m.createdAt | date: 'd/MM HH:mm' : undefined : i18n.locale()) } }}
                  · <button class="link small" (click)="copy(m)">{{ (copied() === m.file ? 'min.copied' : 'min.copy') | t }}</button></div>
                @for (b of blocks(m.body); track $index) {
                  @switch (b.kind) {
                    @case ('h') { <div class="voice-sum-h">{{ b.text }}</div> }
                    @case ('li') { <div class="voice-sum-li">{{ b.text }}</div> }
                    @default { <p>{{ b.text }}</p> }
                  }
                }
              </div>
            } @else {
              <div class="voice-summary small muted">{{ 'min.noLang' | t: { l: langOf(r.id).toUpperCase() } }}</div>
            }
          }
        </div>
      } @empty {
        @if (list.value()) { <div class="card empty">{{ 'min.none' | t }}</div> }
      }
    </div>
  `,
})
export class MinutesPage {
  private readonly api = inject(Api);
  protected readonly i18n = inject(I18n);
  protected readonly langs: MinuteLang[] = ['it', 'en'];

  protected readonly days = signal(Number(stored(DAYS_KEY)) || 30);
  protected readonly list = httpResource<MinutesList>(() => `/api/minutes?days=${this.days()}`);
  protected readonly job = signal<MinuteJob | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly open = signal<ReadonlySet<string>>(new Set());
  /** Language shown per row; default = the app language. */
  private readonly lang = signal<Record<string, MinuteLang>>({});
  protected readonly copied = signal<string | null>(null);
  private target: string | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;

  /** The newest job: started here, or found running when the page was opened. */
  private readonly curJob = computed(() => {
    const a = this.job(), b = this.list.value()?.job ?? null;
    return !a ? b : !b ? a : a.id >= b.id ? a : b;
  });
  protected readonly running = computed(() => this.curJob()?.status === 'running');
  /** Row whose minute is being written. */
  protected readonly busyRow = computed(() => {
    const j = this.curJob();
    if (j?.status !== 'running') return null;
    return this.list.value()?.rows.find((r) => r.date === j.date && r.from <= j.to && r.to >= j.from)?.id ?? null;
  });
  protected readonly stepLabel = computed(() => {
    const step = this.curJob()?.steps.at(-1)?.label ?? 'start';
    return this.i18n.t(`min.step.${['start', 'skill', 'read', 'write'].includes(step) ? step : 'other'}`);
  });

  constructor() {
    // a run already in progress (page reloaded): follow it
    this.timer = setInterval(() => void this.poll(), 2500);
    inject(DestroyRef).onDestroy(() => clearInterval(this.timer));
  }

  private async poll() {
    if (!this.running()) return;
    try {
      const j = await this.api.minuteJob();
      this.job.set(j);
      if (j && j.status !== 'running') {
        if (j.status === 'error') this.error.set(j.error ?? 'error');
        if (this.target && j.status === 'ok') this.open.update((s) => new Set(s).add(this.target!));
        this.target = null;
        this.list.reload();
      }
    } catch { /* backend restarting: try again */ }
  }

  protected setDays(n: number) {
    this.days.set(n);
    store(DAYS_KEY, String(n));
  }

  protected langOf(id: string): MinuteLang {
    return this.lang()[id] ?? (this.i18n.lang() === 'en' ? 'en' : 'it');
  }
  protected setLang(id: string, l: MinuteLang) {
    this.lang.update((m) => ({ ...m, [id]: l }));
    this.open.update((s) => new Set(s).add(id));
  }
  protected shown(r: MinuteRow): MinuteDoc | null {
    return r.minutes[this.langOf(r.id)];
  }
  protected toggleOpen(id: string) {
    const n = new Set(this.open());
    if (n.has(id)) n.delete(id); else n.add(id);
    this.open.set(n);
  }

  protected async create(r: MinuteRow) {
    this.error.set(null);
    this.target = r.id;
    try {
      this.job.set(await this.api.createMinute(r.date, r.from, r.to));
    } catch (err: any) {
      this.target = null;
      this.error.set(err?.error?.error ?? String(err));
    }
  }

  protected async copy(m: MinuteDoc) {
    try {
      await navigator.clipboard.writeText(m.body);
      this.copied.set(m.file);
      setTimeout(() => this.copied.set(null), 1500);
    } catch (err) {
      this.error.set(String(err));
    }
  }

  /** Light Markdown: headings, bullets, paragraphs (bold markers dropped). */
  protected blocks(body: string) {
    return body.split(/\r?\n/).filter((l) => l.trim()).map((l) => {
      const text = l.replace(/\*\*(.+?)\*\*/g, '$1').trim();
      if (/^#{1,6}\s/.test(text)) return { kind: 'h', text: text.replace(/^#+\s*/, '') };
      if (/^[-*]\s/.test(text)) return { kind: 'li', text: text.replace(/^[-*]\s*/, '') };
      return { kind: 'p', text };
    });
  }
}
