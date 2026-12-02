import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { DatePipe, NgTemplateOutlet } from '@angular/common';
import { httpResource } from '@angular/common/http';
import { Api } from '../../core/api';
import { I18n, TPipe } from '../../core/i18n';
import type { MinuteDoc, MinuteJob, MinuteLang, MinuteRow, MinutesList, Project } from '../../core/models';

const DAYS_KEY = 'pjm.minutesDays';
function stored(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function store(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* session only */ }
}

/**
 * Meeting minutes: the voice recordings, newest first — those in a calendar meeting, then the uncategorized ones.
 * "Create minute" runs the pjm-minutes skill (light model) which writes the minute in Italian and English; the IT / EN
 * switch on each row chooses which one is shown. "Edit" sets name, project and meeting, and joins / splits recordings.
 */
@Component({
  selector: 'app-minutes',
  imports: [DatePipe, NgTemplateOutlet, TPipe],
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

    @if (list.value(); as l) {
      @if (!l.rows.length) { <div class="card empty">{{ 'min.none' | t }}</div> }
      @if (meetingRows().length) {
        <h2 class="min-sec">{{ 'min.sec.meetings' | t }}</h2>
        <div class="minutes-list">
          @for (r of meetingRows(); track r.id) { <ng-container *ngTemplateOutlet="row; context: { $implicit: r }" /> }
        </div>
      }
      @if (uncatRows().length) {
        <h2 class="min-sec">{{ 'min.sec.uncat' | t: { n: uncatRows().length } }}</h2>
        <p class="muted small">{{ 'min.uncatHelp' | t }}</p>
        <div class="minutes-list">
          @for (r of uncatRows(); track r.id) { <ng-container *ngTemplateOutlet="row; context: { $implicit: r }" /> }
        </div>
      }
    }

    <ng-template #row let-r>
        <div class="voice-disc card">
          <div class="voice-disc-head">
            <span class="time small">
              <div>{{ r.date | date: 'EEE d MMM' : undefined : i18n.locale() }}</div>
              <div class="muted">{{ r.from.slice(0, 5) }}–{{ r.to.slice(0, 5) }}</div>
            </span>
            <div class="what">
              <div>
                @if (r.name || !r.meeting) {
                  <strong>{{ r.name || ('min.untitled' | t: { t: r.from.slice(0, 5) }) }}</strong>
                } @else if (r.meeting.webLink) { <a [href]="r.meeting.webLink" target="_blank">{{ r.meeting.subject }}</a> } @else { {{ r.meeting.subject }} }
                @if (r.project) { <span class="badge info" [title]="r.project.id">{{ r.project.name }}</span> }
                @if (r.minutes.it || r.minutes.en) { <span class="badge green">{{ 'min.done' | t }}</span> }
                @if (r.joined.length) { <span class="badge">{{ 'min.joinedN' | t: { n: r.joined.length + 1 } }}</span> }
              </div>
              <div class="small muted">
                @if (r.meeting; as m) {
                  @if (r.name) {
                    @if (m.webLink) { <a [href]="m.webLink" target="_blank">{{ m.subject }}</a> } @else { {{ m.subject }} } ·
                  }
                  {{ m.start | date: 'HH:mm' : undefined : i18n.locale() }}–{{ m.end | date: 'HH:mm' : undefined : i18n.locale() }}
                  · {{ m.organizerName }} · {{ 'voice.attendees' | t: { n: m.attendees.length } }}
                  @if (m.client) { · {{ m.client }} }
                  @if (r.meetingSource === 'manual') { · {{ 'min.manual' | t }} }
                } @else {
                  {{ 'min.noMeeting' | t }}
                }
                · {{ 'min.lines' | t: { n: r.lines } }}
              </div>
            </div>
          </div>
          <div class="voice-disc-actions small">
            @if (r.minutes.it || r.minutes.en) {
              <button class="link" (click)="toggleOpen(r.id)">{{ (open().has(r.id) ? 'min.hide' : 'min.show') | t }}</button>
            }
            <button class="link" (click)="toggleEdit(r.id)" [disabled]="saving()">{{ 'min.edit' | t }}</button>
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
          @if (editing() === r.id) {
            <div class="voice-summary min-edit small">
              <label>{{ 'min.name' | t }}
                <input #nm type="text" maxlength="200" [value]="r.name ?? ''" [placeholder]="'min.namePh' | t"
                  (keydown.enter)="save(r, nm.value, pj.value, mt.value)" (keydown.escape)="editing.set(null)" />
              </label>
              <label>{{ 'min.project' | t }}
                <select #pj>
                  <option value="">{{ 'min.noProject' | t }}</option>
                  @for (p of projects.value() ?? []; track p.id) {
                    <option [value]="p.id" [selected]="r.project?.id === p.id">{{ p.name }}@if (p.client) { · {{ p.client }} }</option>
                  }
                </select>
              </label>
              <label>{{ 'min.meeting' | t }}
                <select #mt>
                  <option value="" [selected]="r.meetingSource === 'auto'">{{ 'min.meetingAuto' | t }}</option>
                  <option value="none" [selected]="r.meetingSource === 'manual' && !r.meeting">{{ 'min.meetingNone' | t }}</option>
                  @for (m of list.value()?.meetings?.[r.date] ?? []; track m.id) {
                    <option [value]="m.id" [selected]="r.meetingSource === 'manual' && r.meeting?.id === m.id">
                      {{ m.start | date: 'HH:mm' : undefined : i18n.locale() }}–{{ m.end | date: 'HH:mm' : undefined : i18n.locale() }} {{ m.subject }}</option>
                  }
                </select>
              </label>
              <div class="min-edit-actions">
                <button class="small primary" (click)="save(r, nm.value, pj.value, mt.value)" [disabled]="saving()">{{ 'min.save' | t }}</button>
                <button class="small" (click)="editing.set(null)">{{ 'min.cancel' | t }}</button>
                <span class="spacer"></span>
                @if (r.prevFrom) {
                  <button class="small" (click)="join(r, r.from, true)" [disabled]="saving() || running()" [title]="'min.joinHelp' | t">
                    {{ 'min.joinPrev' | t: { t: r.prevFrom.slice(0, 5) } }}</button>
                }
                @for (j of r.joined; track j) {
                  <button class="small" (click)="join(r, j, false)" [disabled]="saving() || running()">{{ 'min.split' | t: { t: j.slice(0, 5) } }}</button>
                }
              </div>
            </div>
          }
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
    </ng-template>
  `,
})
export class MinutesPage {
  private readonly api = inject(Api);
  protected readonly i18n = inject(I18n);
  protected readonly langs: MinuteLang[] = ['it', 'en'];

  protected readonly days = signal(Number(stored(DAYS_KEY)) || 30);
  protected readonly list = httpResource<MinutesList>(() => `/api/minutes?days=${this.days()}`);
  protected readonly projects = httpResource<Project[]>(() => '/api/projects');
  protected readonly meetingRows = computed(() => (this.list.value()?.rows ?? []).filter((r) => r.meeting));
  protected readonly uncatRows = computed(() => (this.list.value()?.rows ?? []).filter((r) => !r.meeting));
  protected readonly editing = signal<string | null>(null);
  protected readonly saving = signal(false);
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

  protected toggleEdit(id: string) {
    this.editing.update((e) => (e === id ? null : id));
  }

  protected save(r: MinuteRow, name: string, project: string, meetingId: string) {
    return this.write(() => this.api.setVoiceLabel(r.date, r.from, { name: name.trim(), project, meetingId }), true);
  }

  /** Join the part starting at `from` to the recording before it, or split it off again. */
  protected join(r: MinuteRow, from: string, join: boolean) {
    return this.write(() => this.api.joinVoice(r.date, from, join), join);
  }

  private async write(fn: () => Promise<unknown>, close: boolean) {
    this.error.set(null);
    this.saving.set(true);
    try {
      await fn();
      if (close) this.editing.set(null);
      this.list.reload();
    } catch (err: any) {
      this.error.set(err?.error?.error ?? String(err));
    } finally {
      this.saving.set(false);
    }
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
