import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { SyncService } from './sync';

export interface CalendarSyncJob {
  id: number; origin: 'manual' | 'auto'; status: 'running' | 'ok' | 'error'; startedAt: string; finishedAt?: string;
  from: string; to: string; events?: number; error?: string; costUsd?: number; denials: string[];
}
export interface CalendarSyncState {
  enabled: boolean; intervalMin: number; range: { from: string; to: string }; model: string; effort: string;
  lastSyncAt: string | null; nextRunAt: string | null; job: CalendarSyncJob | null;
}

/**
 * Calendar sync of the week (pjm-calendar skill, light model): automatic every 15 minutes when switched on
 * (setting kept by the backend, so it runs while the app page is closed too) and manual ("Sync calendar").
 * Polls the backend; when a new calendar lands, pages reload through SyncService.notifyChanged().
 */
@Injectable({ providedIn: 'root' })
export class CalendarSyncService {
  private readonly http = inject(HttpClient);
  private readonly sync = inject(SyncService);
  readonly state = signal<CalendarSyncState | null>(null);
  readonly running = computed(() => this.state()?.job?.status === 'running');
  readonly error = signal<string | null>(null);
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;

  init() {
    if (this.started) return;
    this.started = true;
    void this.poll();
  }

  async setEnabled(enabled: boolean) {
    this.error.set(null);
    this.apply(await firstValueFrom(this.http.put<CalendarSyncState>('/api/calendar-sync', { enabled })));
    this.schedule();
  }

  async run() {
    this.error.set(null);
    try {
      await firstValueFrom(this.http.post<CalendarSyncJob>('/api/calendar-sync/run', {}));
    } catch (err: any) {
      this.error.set(err?.error?.error ?? String(err?.message ?? err));
    }
    await this.poll();
  }

  private apply(s: CalendarSyncState) {
    const prev = this.state();
    this.state.set(s);
    if (prev && s.lastSyncAt && s.lastSyncAt !== prev.lastSyncAt) this.sync.notifyChanged();
  }

  private async poll() {
    try {
      this.apply(await firstValueFrom(this.http.get<CalendarSyncState>('/api/calendar-sync')));
    } catch {
      /* backend down: try again later */
    }
    this.schedule();
  }

  /** Every 2 s while a run is going, otherwise every minute. */
  private schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), this.running() ? 2000 : 60_000);
  }
}
