import { Component, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { I18n, TPipe } from '../core/i18n';
import { VoiceService } from '../core/voice';

/** Settings → Voice listening: the feature switch, listening, language and the local whisper.cpp server. */
@Component({
  selector: 'app-voice-settings',
  imports: [TPipe, DatePipe],
  template: `
    <div class="card">
      <h2>{{ 'voice.title' | t }}</h2>
      <p class="help small muted">{{ 'voice.help' | t }}</p>
      @if (voice.status(); as s) {
        <div class="setting">
          <div>
            <div class="label">{{ 'voice.feature' | t }}</div>
            <div class="help">{{ 'voice.featureHelp' | t }}</div>
          </div>
          <div class="segmented">
            <button [class.on]="s.enabled" (click)="voice.saveSettings({ enabled: true })">{{ 'common.on' | t }}</button>
            <button [class.on]="!s.enabled" (click)="voice.saveSettings({ enabled: false })">{{ 'common.off' | t }}</button>
          </div>
        </div>
        @if (s.enabled) {
          <div class="setting">
            <div>
              <div class="label">{{ 'voice.listen' | t }}</div>
              <div class="help">
                @if (s.listening) {
                  @switch (s.server) {
                    @case ('starting') { <span class="amber-text">{{ 'voice.srv.starting' | t }}</span> }
                    @case ('ready') { <span class="green-text">{{ (voice.otherTab() ? 'voice.otherTab' : 'voice.srv.ready') | t }}</span> }
                    @case ('error') { <span class="red-text">{{ s.serverError }}</span> }
                  }
                } @else {
                  {{ 'voice.off' | t }}@if (s.stoppedReason === 'idle') { · {{ 'voice.idleStopped' | t }} }
                  @if (s.stoppedReason === 'silence') { · {{ 'voice.silenceStopped' | t: { n: s.silenceStopMinutes } }} }
                }
                · {{ 'voice.today' | t: { n: s.today } }}
                @if (voice.error(); as e) { <div class="red-text">{{ e }}</div> }
              </div>
            </div>
            <button [class.primary]="!s.listening" (click)="voice.toggle()" [disabled]="!!voice.busy()">
              {{ (voice.busy() === 'stopping' ? 'voice.stopping' : voice.busy() === 'starting' ? 'voice.starting' : s.listening ? 'voice.stop' : 'voice.start') | t }}
            </button>
          </div>
          <div class="setting">
            <div>
              <div class="label">{{ 'voice.autoStart' | t }}</div>
              <div class="help">
                {{ 'voice.autoStartHelp' | t }}
                @if (s.autoStart && s.nextMeeting) { <div>{{ 'voice.nextMeeting' | t: { m: s.nextMeeting.subject, d: (s.nextMeeting.start | date: 'HH:mm' : undefined : i18n.locale()) } }}</div> }
              </div>
              <label class="small">{{ 'voice.minutesBefore' | t }}
                <input type="number" min="0" max="30" class="voice-min" [value]="s.autoStartMinutes"
                  (change)="voice.saveSettings({ autoStartMinutes: +$any($event.target).value })" /></label>
            </div>
            <div class="segmented">
              <button [class.on]="s.autoStart" (click)="voice.saveSettings({ autoStart: true })">{{ 'common.on' | t }}</button>
              <button [class.on]="!s.autoStart" (click)="voice.saveSettings({ autoStart: false })">{{ 'common.off' | t }}</button>
            </div>
          </div>
          <div class="setting">
            <div>
              <div class="label">{{ 'voice.silenceStop' | t }}</div>
              <div class="help">{{ 'voice.silenceStopHelp' | t }}</div>
            </div>
            <label class="small"><input type="number" min="0" max="240" class="voice-min" [value]="s.silenceStopMinutes"
              (change)="voice.saveSettings({ silenceStopMinutes: +$any($event.target).value })" /> {{ 'voice.minutes' | t }}</label>
          </div>
          <div class="setting">
            <div>
              <div class="label">{{ 'voice.language' | t }}</div>
              <div class="help">{{ 'voice.languageHelp' | t }}</div>
            </div>
            <div class="segmented">
              @for (l of langs; track l) {
                <button [class.on]="s.language === l" (click)="voice.saveSettings({ language: l })">{{ l === 'auto' ? ('voice.auto' | t) : l.toUpperCase() }}</button>
              }
            </div>
          </div>
          <div class="setting stack">
            <div class="small">
              @if (s.url) { {{ 'voice.external' | t: { u: s.url } }} }
              @else {
                {{ 'voice.exe' | t }}: @if (s.exeFound) { <span class="green-text">{{ s.exeFound }}</span> } @else { <span class="red-text">{{ 'voice.notFound' | t }}</span> }
                <br />{{ 'voice.model' | t }}: @if (s.modelFound) { <span class="green-text">{{ s.modelFound }}</span> } @else { <span class="red-text">{{ 'voice.notFound' | t }}</span> }
                @if (!s.exeFound || !s.modelFound) { <div class="muted">{{ 'voice.install' | t }}</div> }
              }
            </div>
            <details class="small">
              <summary class="muted">{{ 'sp.advanced' | t }}</summary>
              <label class="form-label">{{ 'voice.exePath' | t }} <input [value]="s.exe" #exe [placeholder]="s.defaultsDir + '\\\\bin\\\\whisper-server.exe'" /></label>
              <label class="form-label">{{ 'voice.modelPath' | t }} <input [value]="s.model" #model [placeholder]="s.defaultsDir + '\\\\models\\\\…'" /></label>
              <label class="form-label">{{ 'voice.threads' | t }} <input type="number" min="1" max="32" [value]="s.threads" #threads /></label>
              <label class="form-label">{{ 'voice.url' | t }} <input [value]="s.url" #url placeholder="http://127.0.0.1:8080" /></label>
              <div class="sync-now">
                @if (saved()) { <span class="small muted">{{ 'voice.saved' | t }}</span> }
                <button class="primary" (click)="save(exe.value, model.value, threads.value, url.value)">{{ 'common.save' | t }}</button>
              </div>
            </details>
          </div>
        }
      }
    </div>
  `,
})
export class VoiceSettingsCard {
  protected readonly voice = inject(VoiceService);
  protected readonly i18n = inject(I18n);
  protected readonly langs = ['auto', 'it', 'en', 'fr'];
  protected readonly saved = signal(false);

  constructor() {
    void this.voice.refresh();
  }

  protected async save(exe: string, model: string, threads: string, url: string) {
    await this.voice.saveSettings({ exe, model, threads: Number(threads), url });
    this.saved.set(true);
    setTimeout(() => this.saved.set(false), 2500);
  }
}
