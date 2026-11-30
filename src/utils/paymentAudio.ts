export type PaymentSoundOutcome = 'played' | 'blocked' | 'muted' | 'unsupported';

const MUTE_PREF_KEY = 'xorvila_checkout_sound_muted_v1';

export function readSoundMutedPreference(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(MUTE_PREF_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveSoundMutedPreference(muted: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MUTE_PREF_KEY, muted ? '1' : '0');
  } catch {
    // ignore storage restriction
  }
}

/**
 * Synthesizes an original, crisp ~1.4 second ascending payment confirmation chime using Web Audio API.
 * Plays clean triad arpeggio + warm harmonic bell tail with smooth envelope (zero harsh square clipping).
 */
export async function playSuccessPaymentSound(muted = false): Promise<PaymentSoundOutcome> {
  if (muted) return 'muted';
  if (typeof window === 'undefined') return 'unsupported';

  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return 'unsupported';

  try {
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        // ignore
      }
    }

    if (ctx.state !== 'running') {
      try {
        await ctx.close();
      } catch {
        // ignore
      }
      return 'blocked';
    }

    const now = ctx.currentTime;
    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(0.0001, now);
    masterGain.gain.exponentialRampToValueAtTime(0.24, now + 0.03);
    masterGain.gain.exponentialRampToValueAtTime(0.0001, now + 1.45);
    masterGain.connect(ctx.destination);

    // Original bright fintech chord progression: G5 -> B5 -> D6 -> G6
    const notes: Array<{ freq: number; start: number; dur: number; peak: number }> = [
      { freq: 783.99, start: 0.0, dur: 0.42, peak: 0.42 },
      { freq: 987.77, start: 0.11, dur: 0.48, peak: 0.46 },
      { freq: 1174.66, start: 0.22, dur: 0.65, peak: 0.52 },
      { freq: 1567.98, start: 0.34, dur: 1.05, peak: 0.62 },
    ];

    for (const n of notes) {
      const osc = ctx.createOscillator();
      const harm = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(n.freq, now + n.start);

      harm.type = 'triangle';
      harm.frequency.setValueAtTime(n.freq * 2, now + n.start);

      const harmGain = ctx.createGain();
      harmGain.gain.setValueAtTime(0.14, now + n.start);

      gain.gain.setValueAtTime(0.0001, now + n.start);
      gain.gain.exponentialRampToValueAtTime(n.peak, now + n.start + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);

      osc.connect(gain);
      harm.connect(harmGain);
      harmGain.connect(gain);
      gain.connect(masterGain);

      osc.start(now + n.start);
      harm.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.05);
      harm.stop(now + n.start + n.dur + 0.05);
    }

    setTimeout(() => {
      ctx.close().catch(() => {});
    }, 1700);

    return 'played';
  } catch {
    return 'blocked';
  }
}
