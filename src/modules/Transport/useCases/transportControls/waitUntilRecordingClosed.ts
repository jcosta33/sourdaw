import { recordingLifecycle } from './recordingLifecycle';

export function waitUntilRecordingClosed(): Promise<void> {
    return recordingLifecycle.waitUntilRecordingClosed();
}
