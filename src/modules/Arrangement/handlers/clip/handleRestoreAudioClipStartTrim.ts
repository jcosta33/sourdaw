import { createHandler } from '#/utils/createHandler';

import { type Clip } from '../../models/Track';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { audioClipStartTrimState } from '../../useCases/clipEditing/audioClipStartTrimState';
import { audioClipTrimOwner } from '../../useCases/clipEditing/audioClipTrimOwner';
import { audioClipTrimTakeSources } from '../../useCases/clipEditing/audioClipTrimTakeSources';
import { updateClip } from '../../useCases/updateClip';

function applyStartTrimFields(clip: Clip, replacement: Clip): Clip {
    const updated = { ...clip, startBeat: replacement.startBeat };
    for (const field of audioClipStartTrimState.optionalFields) {
        if (field === 'skipMicroFadeIn') {
            if (replacement.skipMicroFadeIn === true) {
                updated.skipMicroFadeIn = true;
            } else {
                delete updated.skipMicroFadeIn;
            }
        } else if (Object.hasOwn(replacement, field)) {
            updated[field] = replacement[field];
        } else {
            delete updated[field];
        }
    }
    return updated;
}

export const handleRestoreAudioClipStartTrim = createHandler<'restoreAudioClipStartTrim'>({
    batchExecution: 'singleton',
    canReportConflict: true,
    canReapplyAfterDivergence: () => true,
    validateSessionActionArguments: audioClipStartTrimState.isPayload,
    validate: (action) => {
        const capture = audioClipStartTrimState.decodePayload(action.payload);
        if (!capture) {
            return false;
        }
        return audioClipTrimOwner.matches(
            capture.direction === 'restore' ? capture.after : capture.before,
            capture.clock,
            capture.takeSourceTransitions,
            capture.direction
        );
    },
    execute: (action) => {
        const capture = audioClipStartTrimState.decodePayload(action.payload);
        if (!capture) {
            return { status: 'conflict' };
        }
        const expected = capture.direction === 'restore' ? capture.after : capture.before;
        const replacement = capture.direction === 'restore' ? capture.before : capture.after;
        if (!audioClipTrimOwner.matches(expected, capture.clock, capture.takeSourceTransitions, capture.direction)) {
            return { status: 'conflict' };
        }
        const proof = audioClipTrimOwner.captureCommitValidation(
            expected,
            replacement,
            capture.clock,
            capture.takeSourceTransitions,
            capture.direction
        );
        if (!proof) {
            return { status: 'conflict' };
        }
        const lanes = audioClipTrimTakeSources.project(
            takeLaneStore.value?.lanes ?? [],
            capture.clipId,
            capture.takeSourceTransitions,
            capture.direction
        );
        if (!lanes) {
            proof.release();
            return { status: 'conflict' };
        }
        if (capture.takeSourceTransitions.length > 0) {
            takeLaneStore.set({ lanes });
        }
        const written = updateClip(capture.clipId, (clip) => applyStartTrimFields(clip, replacement));
        if (!written) {
            proof.release();
            return { status: 'conflict' };
        }
        return { status: 'written', commitValidation: proof };
    },
    describe: () => ({ label: 'Restore audio clip start', inverseAction: null }),
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: false,
});
