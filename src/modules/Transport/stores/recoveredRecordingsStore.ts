import { createStore } from '#/infra/store/createStore';

export type RecoverableRecordingTakeSource = 'arrangement' | 'loopStation';

export type RecoverableRecordingTakeItem = {
    version: 1;
    takeId: string;
    tempFile: string;
    projectId: string | null;
    trackId: string;
    trackName: string | null;
    startBeat: number;
    sampleRate: number;
    channelCount: 1 | 2;
    latencySeconds: number;
    startedAtMs: number;
    source: RecoverableRecordingTakeSource;
    frameCount: number;
    durationSeconds: number;
    byteLength: number;
};

export type RecoveredRecordingsStoreState = {
    projectId: string | null;
    takes: RecoverableRecordingTakeItem[];
};

export const defaultRecoveredRecordingsStoreState: RecoveredRecordingsStoreState = {
    projectId: null,
    takes: [],
};

export const recoveredRecordingsStore = createStore<RecoveredRecordingsStoreState>({
    initialData: defaultRecoveredRecordingsStoreState,
});

export const recoveredRecordingsScanState = {
    generation: 0,
    requestSilentScan: null as (() => Promise<RecoverableRecordingTakeItem[]>) | null,
};
