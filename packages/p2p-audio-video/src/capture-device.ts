import { WritableStore, type MediaKind, type PageEnvironment, type Store, type Unsubscribe } from '@ningelschlingel/p2p-session';

/**
 *   off          not started
 *   starting     waiting for the permission prompt or the device
 *   live         capturing
 *   blocked      the user (or a policy) denied access
 *   unavailable  no usable device (none there, or another application holds it)
 *   insecure     the page is not served over HTTPS or from localhost, so the browser offers no devices
 */
export type DeviceState = 'off' | 'starting' | 'live' | 'blocked' | 'unavailable' | 'insecure';

/**
 * One microphone or camera as a live track. Started on demand; stop it as soon as it is not
 * needed, so that the recording light goes off. Phones end the track when the tab goes to the
 * background: it is acquired again on return.
 */
export class CaptureDevice {
  readonly state: Store<DeviceState>;
  readonly track: Store<MediaStreamTrack | null>;

  private readonly stateValue = new WritableStore<DeviceState>('off');
  private readonly trackValue = new WritableStore<MediaStreamTrack | null>(null);
  private wanted = false;
  /** Increased by every acquire and stop: a permission prompt that resolves late is then discarded. */
  private generation = 0;
  private stopFollowingVisibility: Unsubscribe | null = null;

  constructor(
    private readonly kind: MediaKind,
    private constraints: MediaTrackConstraints,
    private readonly environment: PageEnvironment,
  ) {
    this.state = this.stateValue.asReadonly();
    this.track = this.trackValue.asReadonly();
  }

  /** Best called from a user gesture: some browsers show the permission prompt only for one. */
  async start(): Promise<void> {
    if (!this.wanted) {
      this.wanted = true;
      this.stopFollowingVisibility = this.environment.onVisibilityChange(this.retryIfUnavailable);
      mediaDevices()?.addEventListener?.('devicechange', this.retryIfUnavailable);
    } else if (this.stateValue.get() === 'live' || this.stateValue.get() === 'starting') {
      return;
    }
    // Also after a failed attempt: the user may have allowed access, or plugged something in.
    await this.reacquire();
  }

  /**
   * Changes what is captured, for example which device. While started, it switches over at once.
   * Returns false when that failed: the previous device then stays on.
   */
  async reconfigure(change: MediaTrackConstraints): Promise<boolean> {
    const next = { ...this.constraints, ...change };
    if (this.wanted && !(await this.acquire(next))) return false;
    this.constraints = next;
    return true;
  }

  stop(): void {
    this.wanted = false;
    this.generation++;
    this.stopFollowingVisibility?.();
    this.stopFollowingVisibility = null;
    mediaDevices()?.removeEventListener?.('devicechange', this.retryIfUnavailable);
    this.release();
    this.stateValue.set('off');
  }

  /** Tries the configured device, and any other if that one is gone. */
  private async reacquire(): Promise<void> {
    if (await this.acquire(this.constraints)) return;
    if (!this.wanted || this.stateValue.get() !== 'unavailable' || !this.constraints.deviceId) return;
    const { deviceId: _gone, ...anyDevice } = this.constraints;
    await this.acquire(anyDevice);
  }

  /** Returns whether the track now live was captured with these constraints. */
  private async acquire(constraints: MediaTrackConstraints): Promise<boolean> {
    const devices = mediaDevices();
    if (!devices?.getUserMedia) {
      this.stateValue.set(globalThis.isSecureContext === false ? 'insecure' : 'unavailable');
      return false;
    }
    const generation = ++this.generation;
    if (!this.trackValue.get()) this.stateValue.set('starting');
    try {
      const stream = await devices.getUserMedia({ [this.kind]: constraints });
      const track = this.kind === 'audio' ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
      if (generation !== this.generation || !this.wanted || !track) {
        for (const unused of stream.getTracks()) unused.stop(); // stopped while the prompt was open
        return false;
      }
      this.release();
      track.addEventListener('ended', this.onTrackEnded);
      this.trackValue.set(track);
      this.stateValue.set('live');
      return true;
    } catch (error) {
      if (generation !== this.generation) return false;
      if (this.trackValue.get()) return false; // switching failed: what we have goes on
      const name = (error as { name?: unknown } | null)?.name;
      this.stateValue.set(name === 'NotAllowedError' || name === 'SecurityError' ? 'blocked' : 'unavailable');
      return false;
    }
  }

  private release(): void {
    const track = this.trackValue.get();
    if (!track) return;
    track.removeEventListener('ended', this.onTrackEnded);
    track.stop();
    this.trackValue.set(null);
  }

  // The OS took the device away (iOS backgrounding, unplugged). Get it back once the page is visible.
  private readonly onTrackEnded = (): void => {
    this.release();
    this.stateValue.set('unavailable');
    if (!this.environment.isHidden()) void this.reacquire();
  };

  private readonly retryIfUnavailable = (): void => {
    if (this.environment.isHidden() || !this.wanted) return;
    const track = this.trackValue.get();
    if (this.stateValue.get() === 'live' && track?.readyState === 'ended') this.onTrackEnded();
    else if (this.stateValue.get() === 'unavailable' && !track) void this.reacquire();
  };
}

function mediaDevices(): MediaDevices | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
}
