import { type AudioGraphBackend, type AudioGraphCommandBatch } from '../../models/AudioGraphBackend';

import { nativeLiveGraphSession, type NativeClipProgrammeSource } from './nativeLiveGraphSessionState';

export async function applyNativeClipBatch(input: {
    backend: AudioGraphBackend;
    source: NativeClipProgrammeSource;
    batch: AudioGraphCommandBatch;
}) {
    function invalidate(): void {
        if (
            nativeLiveGraphSession.backend === input.backend &&
            nativeLiveGraphSession.clipProgrammeSource === input.source
        ) {
            nativeLiveGraphSession.clipProgrammeSource = null;
        }
    }
    try {
        const result = await input.backend.apply(input.batch);
        if (
            result.application === 'needs-reconcile' ||
            (result.application === 'not-applied' && result.admissionUnknown)
        ) {
            invalidate();
        }
        return result;
    } catch (error) {
        invalidate();
        throw error;
    }
}
