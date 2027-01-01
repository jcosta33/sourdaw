import { collectDynamicsCompressorNodes } from './collectDynamicsCompressorNodes';

/**
 * Prime each dynamics compressor with `attack = 1, release = 0` at `t = 0` so
 * Blink's internal detector settles rapidly across `[0, warmupSeconds)`. Call
 * this AFTER `scheduleTrackClips` so it overwrites any beat-0 automation seed
 * re-anchored at `t = 0`.
 */
export function scheduleDynamicsWarmupAttackRelease(
    deviceEntriesByTrack: Parameters<typeof collectDynamicsCompressorNodes>[0],
    warmupSeconds?: number
): void {
    if (warmupSeconds !== undefined && warmupSeconds <= 0) {
        return;
    }
    for (const comp of collectDynamicsCompressorNodes(deviceEntriesByTrack)) {
        comp.attack?.setValueAtTime(1, 0);
        comp.release?.setValueAtTime(0, 0);
    }
}
