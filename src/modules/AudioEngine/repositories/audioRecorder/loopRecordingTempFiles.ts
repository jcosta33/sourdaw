import { createHmrPersistentState } from '#/utils/HMR/createHmrPersistentState';

/** Slot backings share the crash sweep without entering the arrangement recording registry. */
export const liveLoopRecordingTempFiles = createHmrPersistentState<Set<string>>(
    'audioRecorder.liveLoopTempFiles',
    () => new Set()
);
