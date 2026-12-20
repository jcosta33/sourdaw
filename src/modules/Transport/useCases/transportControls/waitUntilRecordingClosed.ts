import { recordingLifecycle } from './recordingLifecycle';

export function waitUntilRecordingClosed(): Promise<void> | undefined {
    if (!recordingLifecycle.isClosingRecording()) {
        return undefined;
    }
    return recordingLifecycle.waitUntilRecordingClosed();
}
