import { releaseTouchAutomationForTrack } from '#/modules/Automation/useCases';

import { updateTrack } from '../../repositories/track/updateTrack';
import { getTrackStoreState } from '../getTrackStoreState';

export function setAutomationMode(
    trackId: string,
    mode: 'read' | 'write' | 'touch' | 'latch' | 'off',
    executionMode?: 'isolated-preview'
): void {
    const wasTouch = getTrackStoreState()?.tracks.find((track) => track.id === trackId)?.automationMode === 'touch';
    updateTrack(trackId, (time) => ({ ...time, automationMode: mode }));
    if (wasTouch && mode === 'read' && executionMode !== 'isolated-preview') {
        releaseTouchAutomationForTrack(trackId);
    }
}
