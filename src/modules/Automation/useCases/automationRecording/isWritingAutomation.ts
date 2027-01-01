import { trackStore } from '#/modules/Arrangement/stores';

import { findRecordingLaneId } from './findRecordingLaneId';
import { activeRecording, touchActive } from './recordingSessionState';

/**
 * Whether any recording session holds a captured value that its pass will commit. A track that is
 * only armed for Write, Latch or Touch has none: its pass records nothing until a gesture lands.
 */
export function isWritingAutomation(): boolean {
    const tracks = trackStore.value?.tracks ?? [];
    return Array.from(activeRecording).some(([key, session]) => {
        if (findRecordingLaneId(session) === null) {
            return false;
        }
        const mode = tracks.find((track) => track.id === session.trackId)?.automationMode;
        if (mode === 'touch') {
            return touchActive.has(key);
        }
        if (mode === 'write' || mode === 'latch') {
            return session.lastValue !== null;
        }
        return false;
    });
}
