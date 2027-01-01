import { beginAutomationTick } from './beginAutomationTick';
import { runAutomationTickLanes } from './runAutomationTickLanes';

export function applyAutomation(currentBeat: number): Set<string> {
    // Track ids whose fader gain this tick's automation composed and wrote.
    // applyVcaGains skips these so the VCA writer defers to the composed value
    // instead of racing it.
    const gainAutomationTrackIds = new Set<string>();
    const tick = beginAutomationTick({ currentBeat, gainAutomationTrackIds });
    if (!tick) {
        return gainAutomationTrackIds;
    }
    runAutomationTickLanes(tick);
    tick.flushLinkedRestores();
    return gainAutomationTrackIds;
}
