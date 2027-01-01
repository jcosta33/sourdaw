import { releaseTouchAutomationForTrack } from '#/modules/Automation/useCases';

import { getTrackStoreState } from '../getTrackStoreState';

export function finalizeDeferredTouchAutomation(trackId: string): void {
    const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId);
    if (track?.automationMode === 'read') {
        releaseTouchAutomationForTrack(trackId);
    }
}
