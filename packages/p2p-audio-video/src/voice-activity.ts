import { WritableStore, type PageEnvironment, type Store, type Unsubscribe } from '@ningelschlingel/p2p-session';

const MEASURE_INTERVAL_MS = 100;
/** Above this level counts as voice ... */
const SPEAKING_RMS = 0.015;
/** ... and "speaking" holds this long after the last loud moment, so that it does not flicker between words. */
const SPEAKING_HOLD_MS = 350;
const FFT_SIZE = 512;

/** Detects voice on a microphone track, whether or not the track is muted. */
export class VoiceActivity {
  readonly speaking: Store<boolean>;

  private readonly speakingValue = new WritableStore(false);
  private context: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private probe: MediaStreamTrack | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopFollowingVisibility: Unsubscribe | null = null;
  private lastLoudAt = 0;

  constructor(private readonly environment: PageEnvironment) {
    this.speaking = this.speakingValue.asReadonly();
  }

  follow(track: MediaStreamTrack | null): void {
    this.stop();
    if (!track || typeof AudioContext === 'undefined') return;
    // A clone, because muting disables the original, and a disabled track carries only silence:
    // "you are muted" hints need to hear the voice nevertheless.
    this.probe = track.clone();
    this.probe.enabled = true;
    this.context = new AudioContext();
    this.analyser = this.context.createAnalyser();
    this.analyser.fftSize = FFT_SIZE;
    this.context.createMediaStreamSource(new MediaStream([this.probe])).connect(this.analyser);
    this.resume();
    this.stopFollowingVisibility = this.environment.onVisibilityChange(() => this.resume());
    this.timer = setInterval(() => this.measure(), MEASURE_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopFollowingVisibility?.();
    this.stopFollowingVisibility = null;
    this.probe?.stop();
    this.probe = null;
    void this.context?.close().catch(() => undefined);
    this.context = null;
    this.analyser = null;
    this.speakingValue.set(false);
  }

  // Browsers start an audio context suspended without a user gesture, and iOS suspends it in the background.
  private resume(): void {
    if (!this.environment.isHidden()) void this.context?.resume().catch(() => undefined);
  }

  private measure(): void {
    if (!this.analyser) return;
    const samples = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(samples);
    let sumOfSquares = 0;
    for (const sample of samples) sumOfSquares += sample * sample;
    const rms = Math.sqrt(sumOfSquares / samples.length);

    const now = Date.now();
    if (rms > SPEAKING_RMS) this.lastLoudAt = now;
    this.speakingValue.set(now - this.lastLoudAt < SPEAKING_HOLD_MS);
  }
}
