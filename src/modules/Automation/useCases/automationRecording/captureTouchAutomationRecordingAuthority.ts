import { trackStore } from '#/modules/Arrangement/stores';

import { discardTouchAutomation } from './discardTouchAutomation';
import { releaseTouchAutomation } from './releaseTouchAutomation';

export function captureTouchAutomationRecordingAuthority(trackId: string, parameterId: string, recordingKey?: string) {
    const owner = Symbol('Touch automation producer');
    return {
        owner,
        release: () => {
            const mode = trackStore.value?.tracks.find((track) => track.id === trackId)?.automationMode;
            // Switching into Latch keeps the held value even without another sample.
            if (mode === 'latch' || mode === 'write') {
                return;
            }
            releaseTouchAutomation(trackId, parameterId, owner, recordingKey);
        },
        discard: () => {
            discardTouchAutomation(trackId, parameterId, owner, recordingKey);
        },
    };
}
