import { type SourceWithFade } from '../../models/SourceWithFade';

/**
 * Cut one source through its optional fade, the ramp ending at `stopAt`. The
 * default is the teardown semantic: one 5 ms ramp after the current clock. An
 * already-stopped node is skipped silently.
 */
export function cutSource(src: SourceWithFade, ctx: BaseAudioContext, stopAt = ctx.currentTime + 0.005): void {
    const now = ctx.currentTime;
    const end = Math.max(now, stopAt);
    try {
        if (src.fadeGainNode) {
            const fadeStart = Math.max(end - 0.005, now);
            const { gain } = src.fadeGainNode;
            if (typeof gain.cancelAndHoldAtTime === 'function') {
                gain.cancelAndHoldAtTime(fadeStart);
            } else {
                gain.cancelScheduledValues(fadeStart);
                gain.setValueAtTime(gain.value, fadeStart);
            }
            gain.linearRampToValueAtTime(0, end);
        }
        src.stop(end);
    } catch {
        /* already stopped */
    }
}
