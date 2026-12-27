import { collectDynamicsCompressorNodes } from './collectDynamicsCompressorNodes';

/**
 * Restore each dynamics compressor's configured attack and release at
 * `warmupSeconds`. Call this BEFORE `scheduleTrackClips` so beat-0 automation
 * lanes on `comp-attack`, `comp-release`, or `lim-release` overwrite the
 * static restore when `compensationDelay === warmupSeconds`.
 */
export function scheduleDynamicsWarmupRestore(
    deviceEntriesByTrack: Parameters<typeof collectDynamicsCompressorNodes>[0],
    warmupSeconds: number
): void {
    if (warmupSeconds <= 0) {
        return;
    }
    for (const comp of collectDynamicsCompressorNodes(deviceEntriesByTrack)) {
        comp.attack?.setValueAtTime(comp.attack.value, warmupSeconds);
        comp.release?.setValueAtTime(comp.release.value, warmupSeconds);
    }
}
