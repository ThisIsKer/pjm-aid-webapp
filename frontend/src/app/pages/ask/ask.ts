import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { HttpErrorResponse, httpResource } from '@angular/common/http';
import { Api } from '../../core/api';
import { I18n, TPipe } from '../../core/i18n';
import type { AskData, AskEntry, AskJob, AskSources } from '../../core/models';

const DAYS_KEY = 'pjm.askDays';
function stored(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function store(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* session only */ }
}

/**
 * "Ask Claude": simple questions answered from the context of the last days only — mail / Teams threads, end-of-day
 * recaps and meeting recaps / minutes (backend/src/ask.ts, light model, no tools). Questions asked one after the other
 * form a conversation (the earlier answers go with the next question) until "New conversation".
 */
@Component({
  selector: 'app-ask',
  imports: [DatePipe, TPipe],
  template: `
    <div class="ask-page">
      <header class="page-head">
        <h1>{{ 'ask.title' | t }}</h1>
        <div class="meta">
          @if (data.value(); as d) { <span class="small" [title]="'ask.modelHelp' | t">{{ 'ask.model' | t: { m: d.model, e: d.effort } }}</span> }
        </div>
      </header>
      <p class="muted small">{{ 'ask.help' | t }}</p>
      @if (error()) { <div class="card warn small">{{ error() }}</div> }

      <div class="card ask-form">
        <textarea [value]="question()" (input)="question.set($any($event.target).value)" (keydown)="key($event)"
          [placeholder]="'ask.placeholder' | t" [disabled]="running()" aria-label="Question"></textarea>
        <div class="ask-bar small">
          <select [value]="days()" (change)="setDays(+$any($event.target).value)" [disabled]="running()">
            @for (n of [1, 3, 7, 14, 30]; track n) { <option [value]="n" [selected]="n === days()">{{ 'ask.lastDays' | t: { n } }}</option> }
          </select>
          @if (conv().length) {
            <span class="muted">{{ 'ask.followUp' | t: { n: conv().length } }}</span>
            <button class="link small" (click)="conv.set([])" [disabled]="running()">{{ 'ask.newConv' | t }}</button>
          }
          <span class="grow"></span>
          <span class="muted">{{ 'ask.shortcut' | t }}</span>
          <button class="primary" (click)="send()" [disabled]="running() || !question().trim()">{{ 'ask.send' | t }}</button>
        </div>
      </div>

      @if (data.value(); as d) {
        @if (!d.history.length) { <p class="muted small">{{ 'ask.none' | t }}</p> }
        @for (e of d.history; track e.id) {
          <div class="card ask-entry" [class.in-conv]="conv().includes(e.id) || e.status === 'running'">
            <div class="ask-q">{{ e.question }}</div>
            <div class="ask-meta small muted">
              <span>{{ 'ask.meta' | t: { d: (e.askedAt | date: 'd/MM HH:mm' : undefined : i18n.locale()), n: e.days } }}</span>
              <span>{{ ctx(e.sources) }}</span>
              @if (e.truncated) { <span>· {{ 'ask.truncated' | t }}</span> }
              @if (conv().includes(e.id)) { <span>· {{ 'ask.inConv' | t }}</span> }
              @if (e.status !== 'running') {
                @if (e.answer) { <button class="link small" (click)="copy(e)">{{ (copied() === e.id ? 'ask.copied' : 'ask.copy') | t }}</button> }
                <button class="link small" (click)="reuse(e)" [disabled]="running()">{{ 'ask.reuse' | t }}</button>
                <button class="link small" (click)="remove(e)">{{ 'ask.delete' | t }}</button>
              }
            </div>
            <div class="voice-summary">
              @if (e.status === 'running') {
                <span class="muted small"><span class="spinner" aria-hidden="true"></span>{{ 'ask.thinking' | t }}</span>
              } @else if (e.status === 'error') {
                <span class="small warn-text">{{ e.error }}</span>
              } @else {
                @for (b of blocks(e.answer ?? ''); track $index) {
                  @switch (b.kind) {
                    @case ('h') { <div class="voice-sum-h">{{ b.text }}</div> }
                    @case ('li') { <div class="voice-sum-li">{{ b.text }}</div> }
                    @default { <p>{{ b.text }}</p> }
                  }
                }
              }
            </div>
          </div>
        }
      }
    </div>
  `,
})
export class AskPage {
  protected readonly i18n = inject(I18n);
  private readonly api = inject(Api);
  protected readonly data = httpResource<AskData>(() => '/api/ask');

  protected readonly question = signal('');
  protected readonly days = signal(Number(stored(DAYS_KEY)) || 7);
  /** Ids of the answered questions of the current conversation (sent with the next question). */
  protected readonly conv = signal<number[]>([]);
  protected readonly error = signal<string | null>(null);
  protected readonly copied = signal<number | null>(null);
  private readonly job = signal<AskJob | null>(null);
  private timer: ReturnType<typeof setInterval> | undefined;

  protected readonly running = computed(() => this.job() ? this.job()!.status === 'running' : this.data.value()?.job?.status === 'running');

  constructor() {
    this.timer = setInterval(() => void this.poll(), 1500);
    inject(DestroyRef).onDestroy(() => clearInterval(this.timer));
  }

  private async poll() {
    if (!this.running()) return;
    try {
      const j = await this.api.askJob();
      this.job.set(j);
      if (!j || j.status !== 'running') {
        if (j?.status === 'ok' && !this.conv().includes(j.id)) this.conv.update((c) => [...c, j.id].slice(-3));
        this.data.reload();
      }
    } catch { /* backend restarting: try again */ }
  }

  protected setDays(n: number) {
    this.days.set(n);
    store(DAYS_KEY, String(n));
  }

  protected key(ev: KeyboardEvent) {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); void this.send(); }
  }

  protected async send() {
    const q = this.question().trim();
    if (!q || this.running()) return;
    this.error.set(null);
    try {
      const e = await this.api.ask(q, this.days(), this.conv());
      this.job.set({ ...e, step: 'start' });
      this.question.set('');
      this.data.reload();
    } catch (err) {
      this.error.set(err instanceof HttpErrorResponse ? err.error?.error ?? err.message : String(err));
    }
  }

  protected reuse(e: AskEntry) {
    this.question.set(e.question);
    this.setDays(e.days);
  }

  protected async remove(e: AskEntry) {
    try {
      await this.api.deleteAsk(e.id);
      this.conv.update((c) => c.filter((id) => id !== e.id));
      this.data.reload();
    } catch (err) {
      this.error.set(String(err));
    }
  }

  protected async copy(e: AskEntry) {
    try {
      await navigator.clipboard.writeText(e.answer ?? '');
      this.copied.set(e.id);
      setTimeout(() => this.copied.set(null), 1500);
    } catch (err) {
      this.error.set(String(err));
    }
  }

  protected ctx(s: AskSources) {
    return this.i18n.t('ask.context', { r: s.recaps, m: s.meetings, t: s.mails });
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
