import { releaseTouchAutomationForTrack } from '#/modules/Automation/useCases';

import { updateTrack } from '../../repositories/track/updateTrack';
import { getTrackStoreState } from '../getTrackStoreState';

export function setAutomationMode(
    trackId: string,
    mode: 'read' | 'write' | 'touch' | 'latch' | 'off',
    options?: { deferTouchFinalization?: boolean }
): void {
    const wasTouch = getTrackStoreState()?.tracks.find((track) => track.id === trackId)?.automationMode === 'touch';
    updateTrack(trackId, (time) => ({ ...time, automationMode: mode }));
    if (wasTouch && mode === 'read' && options?.deferTouchFinalization !== true) {
        releaseTouchAutomationForTrack(trackId);
    }
}

export function finalizeDeferredTouchAutomation(trackId: string): void {
    const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId);
    if (track?.automationMode === 'read') {
        releaseTouchAutomationForTrack(trackId);
    }
}
