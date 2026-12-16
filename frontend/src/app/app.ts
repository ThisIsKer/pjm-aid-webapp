import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { CalendarSyncService } from './core/calendar-sync';
import { I18n, TPipe } from './core/i18n';
import { SecretaryService } from './core/secretary';
import { SyncService } from './core/sync';
import { Theme } from './core/theme';
import { VoiceService } from './core/voice';
import { SyncOverlay } from './shared/sync-overlay';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, TPipe, SyncOverlay],
  templateUrl: './app.html',
  host: { '(document:keydown.escape)': 'navOpen.set(false)' },
})
export class App {
  protected readonly i18n = inject(I18n);
  /** Instantiated here so the saved theme is applied at startup. */
  private readonly theme = inject(Theme);
  protected readonly sync = inject(SyncService);
  protected readonly secretary = inject(SecretaryService);
  protected readonly voice = inject(VoiceService);
  private readonly calendarSync = inject(CalendarSyncService);
  protected readonly micTitle = computed(() => {
    const v = this.voice;
    const s = v.status();
    if (v.busy() === 'stopping') return this.i18n.t('nav.voiceStopping', { n: v.pending() });
    if (v.busy() === 'starting') return this.i18n.t('nav.voiceStarting');
    if (!v.listening()) return this.i18n.t('nav.voiceOff');
    if (v.needsGesture()) return this.i18n.t('nav.voiceResume');
    if (s?.server === 'starting') return this.i18n.t('nav.voiceStarting');
    if (s?.server === 'error') return this.i18n.t('nav.voiceError', { e: s.serverError });
    if (v.error()) return this.i18n.t('nav.voiceError', { e: v.error() });
    if (s?.autoMeeting) return this.i18n.t('nav.voiceOnAuto', { m: s.autoMeeting.subject, n: s.today });
    return this.i18n.t('nav.voiceOn', { n: s?.today ?? 0 });
  });
  /** The navigation menu is hidden; the PJM aid logo opens it. */
  protected readonly navOpen = signal(false);
  protected readonly nav = [
    { path: '/dashboard', label: 'nav.dashboard' },
    { path: '/projects', label: 'nav.projects' },
    { path: '/uat-golive', label: 'nav.uatGolive' },
    { path: '/secretary', label: 'nav.secretary' },
    { path: '/ask', label: 'nav.ask' },
    { path: '/minutes', label: 'nav.minutes' },
    { path: '/mail', label: 'nav.mail' },
    { path: '/todo', label: 'nav.todo' },
    { path: '/overtime', label: 'nav.overtime' },
    { path: '/docs', label: 'nav.docs' },
  ];

  constructor() {
    document.documentElement.lang = this.i18n.lang();
    // first opening of the day → daily sync (blocking overlay); otherwise follow a sync already running
    void this.sync.init();
    // follow a secretary run already in progress (started before a reload)
    void this.secretary.init();
    // voice listening: resume capture if it was on before a reload
    void this.voice.init();
    // calendar of the week: follow the automatic 15-minute sync and manual runs
    this.calendarSync.init();
  }
}
