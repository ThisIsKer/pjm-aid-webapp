import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type { SecretaryJob, VoiceSettings, VoiceStatus } from './models';
import { I18n } from './i18n';

/** Collects the microphone in blocks of 4096 samples and hands them to the page (runs on the audio thread). */
const WORKLET = `
class PjmCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(4096); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === this.buf.length) { this.port.postMessage(this.buf); this.buf = new Float32Array(4096); this.n = 0; }
    }
    return true;
  }
}
registerProcessor('pjm-capture', PjmCapture);
`;

export interface Segment { samples: Float32Array; rate: number; startedAt: Date }

/**
 * Energy-based speech detector: keeps a noise floor, opens a segment when the level rises above it (with 0.4 s of
 * pre-roll), closes it after 0.9 s of silence (0.3 s once it is longer than 20 s, hard cut at 28 s: Whisper works
 * on 30 s windows). Segments with less than 0.5 s of speech are dropped.
 */
export class Segmenter {
  private noise = 0.003;
  private speaking = false;
  private chunks: Float32Array[] = [];
  private pre: Float32Array[] = [];
  private total = 0;
  private voiced = 0;
  private silent = 0;
  private startedAt = new Date();
  private readonly rate: number;
  private readonly emit: (s: Segment) => void;
  private readonly onLevel: (rms: number, speaking: boolean) => void;

  constructor(rate: number, emit: (s: Segment) => void, onLevel: (rms: number, speaking: boolean) => void) {
    this.rate = rate;
    this.emit = emit;
    this.onLevel = onLevel;
  }

  push(chunk: Float32Array) {
    let sum = 0;
    for (let i = 0; i < chunk.length; i++) sum += chunk[i]! * chunk[i]!;
    const rms = Math.sqrt(sum / chunk.length);
    const dur = chunk.length / this.rate;
    const loud = rms > Math.max(this.noise * 3, 0.006);
    if (!this.speaking) {
      // the floor follows quiet stretches quickly and creeps up slowly under constant noise (fan, air conditioning)
      this.noise = loud ? this.noise * 1.003 : this.noise * 0.95 + rms * 0.05;
      this.pre.push(chunk);
      while (this.pre.length * dur > 0.4) this.pre.shift();
      if (loud) {
        this.speaking = true;
        this.chunks = this.pre;
        this.pre = [];
        this.total = this.chunks.length * dur;
        this.startedAt = new Date(Date.now() - this.total * 1000);
        this.voiced = dur;
        this.silent = 0;
      }
    } else {
      this.chunks.push(chunk);
      this.total += dur;
      if (loud) { this.voiced += dur; this.silent = 0; } else this.silent += dur;
      if (this.silent >= (this.total > 20 ? 0.3 : 0.9) || this.total >= 28) this.flush();
    }
    this.onLevel(rms, this.speaking);
  }

  /** Closes the current segment (also when listening stops mid-sentence). */
  flush() {
    if (this.speaking && this.voiced >= 0.5) {
      const samples = new Float32Array(this.chunks.reduce((n, c) => n + c.length, 0));
      let o = 0;
      for (const c of this.chunks) { samples.set(c, o); o += c.length; }
      this.emit({ samples, rate: this.rate, startedAt: this.startedAt });
    }
    this.speaking = false;
    this.chunks = [];
    this.total = this.voiced = this.silent = 0;
  }
}

/** Mono 16 kHz 16-bit WAV, what whisper.cpp expects (no ffmpeg needed on the server). */
export function toWav16k(samples: Float32Array, rate: number): Blob {
  const ratio = rate / 16000;
  const n = Math.floor(samples.length / ratio);
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 16000, true);
  v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * ratio);
    const b = Math.max(a + 1, Math.floor((i + 1) * ratio));
    let s = 0;
    for (let j = a; j < b && j < samples.length; j++) s += samples[j]!;
    const x = Math.max(-1, Math.min(1, s / (b - a)));
    v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

/**
 * Voice listening for the secretary. Listening is a switch kept by the backend (always off after a backend
 * restart); while it is on, this tab captures the microphone, cuts speech segments and posts them to
 * /api/voice/segments, which transcribes them with the local whisper.cpp server. Only one tab captures at a time.
 */
@Injectable({ providedIn: 'root' })
export class VoiceService {
  private readonly http = inject(HttpClient);
  private readonly i18n = inject(I18n);
  readonly status = signal<VoiceStatus | null>(null);
  readonly enabled = computed(() => !!this.status()?.enabled);
  readonly listening = computed(() => !!this.status()?.listening);
  /** This tab holds the microphone. */
  readonly capturing = signal(false);
  /** Listening is on but another tab of the app has the microphone. */
  readonly otherTab = signal(false);
  /** The browser suspended audio until the page is clicked (after a reload). */
  readonly needsGesture = signal(false);
  readonly speaking = signal(false);
  readonly error = signal<string | null>(null);
  /** Segments waiting for Whisper. */
  readonly pending = signal(0);
  /** Incremented when a new line was written: the Secretary page reloads the transcript. */
  readonly changed = signal(0);
  /** Start / stop in progress: the button is disabled and the status poll must not reopen the microphone. */
  readonly busy = signal<'starting' | 'stopping' | null>(null);

  private stream?: MediaStream;
  private ctx?: AudioContext;
  private segmenter?: Segmenter;
  private queue: Segment[] = [];
  private sending = false;
  private releaseLock?: () => void;
  private heartbeat?: ReturnType<typeof setInterval>;
  private poll?: ReturnType<typeof setInterval>;
  private initialised = false;

  async init() {
    if (this.initialised) return;
    this.initialised = true;
    await this.refresh();
    if (this.listening()) await this.startCapture();
    this.poll = setInterval(() => void this.refresh(), 10_000);
  }

  async refresh() {
    try {
      const s = await firstValueFrom(this.http.get<VoiceStatus>('/api/voice/status'));
      this.status.set(s);
      if (!s.listening && (this.capturing() || this.otherTab())) this.stopCapture();
      // after a reload, or when the tab that had the microphone was closed
      else if (s.listening && !this.busy() && !this.capturing() && !this.stream) await this.startCapture();
      // a meeting starts within the configured minutes: start listening (once per meeting, decided by the backend)
      else if (s.autoStartDue && !s.listening && !this.busy()) await this.start(true);
    } catch {
      /* backend down: the pages show it */
    }
  }

  async toggle() {
    if (this.busy()) return; // a start or stop is still running: ignore extra clicks
    if (this.needsGesture()) { await this.resume(); return; }
    this.listening() ? await this.stop() : await this.start();
  }

  async start(auto = false) {
    this.error.set(null);
    this.busy.set('starting');
    try {
      // ask for the microphone first, inside the click: the browser shows its permission prompt here
      if (!(await this.startCapture())) return;
      this.status.set(await firstValueFrom(this.http.post<VoiceStatus>('/api/voice/listen', { on: true, auto, lang: this.i18n.lang() })));
    } catch (err: any) {
      this.error.set(err?.error?.error ?? String(err));
      this.stopCapture();
    } finally {
      this.busy.set(null);
    }
  }

  async stop() {
    this.busy.set('stopping');
    try {
      this.stopCapture(); // the microphone closes now; the sentence in progress goes to the queue
      // let the queued sentences reach Whisper before it is switched off (max 60 s)
      for (let i = 0; i < 300 && (this.sending || this.queue.length); i++) await new Promise((r) => setTimeout(r, 200));
      this.error.set(null);
      this.status.set(await firstValueFrom(this.http.post<VoiceStatus>('/api/voice/listen', { on: false, lang: this.i18n.lang() })));
    } catch {
      /* backend down: it switches itself off after 3 minutes without heartbeats */
    } finally {
      this.busy.set(null);
    }
  }

  async saveSettings(body: Partial<VoiceSettings>) {
    this.status.set(await firstValueFrom(this.http.put<VoiceStatus>('/api/voice/settings', body)));
    if (!this.listening()) this.stopCapture();
  }

  /** "Riassumi": a secretary run that summarises the lines from..to (HH:MM:SS) of the day. */
  summarize(date: string, from: string, to: string, lang: 'it' | 'en') {
    return firstValueFrom(this.http.post<SecretaryJob>('/api/voice/summaries', { date, from, to, lang }));
  }

  deleteLine(date: string, index: number, time: string) {
    return firstValueFrom(this.http.delete<{ ok: boolean }>(`/api/voice/transcripts/${date}/${index}?time=${encodeURIComponent(time)}`));
  }

  private async startCapture(): Promise<boolean> {
    if (this.stream) return true;
    // one capturing tab: the others just show the state
    const got = await new Promise<boolean>((resolve) => {
      if (!navigator.locks) { resolve(true); return; }
      void navigator.locks.request('pjm-voice-capture', { ifAvailable: true }, (lock) => {
        if (!lock) { resolve(false); return; }
        resolve(true);
        return new Promise<void>((release) => (this.releaseLock = release));
      });
    });
    if (!got) { this.otherTab.set(true); return true; }
    this.otherTab.set(false);
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      this.ctx = new AudioContext();
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
      await this.ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      const node = new AudioWorkletNode(this.ctx, 'pjm-capture');
      const mute = this.ctx.createGain();
      mute.gain.value = 0;
      this.ctx.createMediaStreamSource(this.stream).connect(node);
      node.connect(mute).connect(this.ctx.destination); // keeps the node pulled by the graph
      this.segmenter = new Segmenter(this.ctx.sampleRate, (s) => this.enqueue(s), (_rms, speaking) => {
        if (speaking !== this.speaking()) this.speaking.set(speaking);
      });
      node.port.onmessage = (e: MessageEvent<Float32Array>) => this.segmenter?.push(e.data);
      this.stream.getAudioTracks()[0]?.addEventListener('ended', () => {
        this.error.set('Microphone disconnected');
        void this.stop();
      });
      this.capturing.set(true);
      if (this.ctx.state === 'suspended') {
        await this.ctx.resume().catch(() => undefined);
        if (this.ctx.state === 'suspended') this.waitForGesture();
      }
      clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => void this.beat(), 30_000);
      return true;
    } catch (err: any) {
      this.error.set(err?.name === 'NotAllowedError' ? 'Microphone permission denied' : (err?.message ?? String(err)));
      this.stopCapture();
      return false;
    }
  }

  private waitForGesture() {
    this.needsGesture.set(true);
    const go = () => void this.resume();
    document.addEventListener('pointerdown', go, { once: true });
    document.addEventListener('keydown', go, { once: true });
  }

  private async resume() {
    await this.ctx?.resume().catch(() => undefined);
    this.needsGesture.set(this.ctx?.state === 'suspended');
  }

  private stopCapture() {
    this.segmenter?.flush();
    this.segmenter = undefined;
    clearInterval(this.heartbeat);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = undefined;
    void this.ctx?.close().catch(() => undefined);
    this.ctx = undefined;
    this.releaseLock?.();
    this.releaseLock = undefined;
    this.capturing.set(false);
    this.otherTab.set(false);
    this.needsGesture.set(false);
    this.speaking.set(false);
  }

  private async beat() {
    try {
      const r = await firstValueFrom(this.http.post<{ listening: boolean }>('/api/voice/heartbeat', {}));
      if (!r.listening) { this.stopCapture(); void this.refresh(); }
    } catch {
      /* backend down: keep capturing, segments wait in the queue */
    }
  }

  private enqueue(s: Segment) {
    this.queue.push(s);
    if (this.queue.length > 30) this.queue.shift(); // Whisper far behind: drop the oldest
    this.pending.set(this.queue.length);
    void this.drain();
  }

  private async drain() {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.queue.length) {
        const s = this.queue[0]!;
        try {
          const r = await firstValueFrom(this.http.post<{ text: string | null }>('/api/voice/segments', toWav16k(s.samples, s.rate), {
            headers: { 'Content-Type': 'audio/wav', 'X-Voice-Start': s.startedAt.toISOString() },
          }));
          this.error.set(null);
          if (r.text) this.changed.update((n) => n + 1);
        } catch (err: any) {
          if (err?.status === 409) { this.queue = []; break; } // listening was switched off
          this.error.set(err?.error?.error ?? err?.message ?? String(err));
          if (err?.status === 0 || err?.status === 503) { await new Promise((r) => setTimeout(r, 5000)); if (this.capturing()) continue; }
        }
        this.queue.shift();
        this.pending.set(this.queue.length);
      }
    } finally {
      this.sending = false;
    }
  }
}
