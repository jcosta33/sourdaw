import { logger } from '#/infra/logger/appLogger';
import { captureAutomergeStorageTransactionScope } from '#/infra/store/storage/createAutomergeStorage';
import { resolveEligibleClipWriteTarget } from '#/modules/Arrangement/stores';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { commitPitchEdit as renderPitchEdit } from '#/modules/AudioEngine/useCases';
import { getSettledProjectId } from '#/modules/Project/stores';
import { digest } from '#/utils/canonicalDigest';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type PitchContourSnapshot, type PitchEditSegmentSnapshot } from '../../events/kneadAppActions';
import { clearClipPitchAnalysis } from '../clearClipPitchAnalysis';
import { kneadClipOperations } from '../kneadClipOperations';

import { findPitchEditClip } from './findPitchEditClip';

export type CommitPitchEditInput = {
    clipId: string;
    segments: PitchEditSegmentSnapshot[];
    contour: PitchContourSnapshot;
    /** Live retune speed and formant-preserve selection the bake must carry
     *  (#2058): after the commit the analysis is cleared, so a setting the
     *  render drops is gone, not corrected later. */
    retuneSpeedMs?: number;
    formantPreserve?: boolean;
};

/**
 * The root the native commit writes its render into, expressed as the
 * renderer's spelling for "inside a directory the app owns": the native path
 * guard joins a relative path onto the app's own IPC scratch root, which is
 * writable without any user grant. An absolute output, in contrast, is checked
 * against user grants — and a desktop open-file pick grants the picked file
 * for reading only (#3404), so deriving `<source>_pitch.wav` beside the source
 * was refused with `Path is outside allowed native file roots` and the WASM
 * fallback became the only renderer that could succeed (#3406).
 */
const PITCH_EDIT_OUTPUT_ROOT = 'pitch-edits';

const SOURCE_CHANGED_MESSAGE =
    "The pitch edit wasn't committed: the clip's audio changed while it was rendering. Try again.";

function pitchEditOutputAudioPath({
    projectId,
    clipId,
    sourceFileId,
    sourceAudioBufferId,
    segments,
    contour,
    retuneSpeedMs,
    formantPreserve,
}: CommitPitchEditInput & {
    projectId: string;
    sourceFileId: string | undefined;
    sourceAudioBufferId: string | undefined;
}): string {
    const identity = digest({
        projectId,
        clipId,
        sourceFileId: sourceFileId ?? null,
        sourceAudioBufferId: sourceAudioBufferId ?? null,
        segments,
        contour: {
            points: contour.points,
            sample_rate: contour.sample_rate,
            hop_size: contour.hop_size,
            algorithm: contour.algorithm ?? null,
        },
        retuneSpeedMs,
        formantPreserve,
    });
    return `${PITCH_EDIT_OUTPUT_ROOT}/v2/${identity}.wav`;
}

/**
 * Implementation behind the `commitPitchEdit` AppAction handler. Renders the manual
 * pitch shift through the AudioEngine render and swaps the clip's source
 * pointers to the rendered output. A clip's source is its file, its cached
 * buffer, or both.
 *
 * Undo is handled by the action layer: `handleCommitPitchEdit.describe()` emits a
 * `restoreClipFileId` inverse, and `executeAppAction` pushes the real undo entry — so
 * this function no longer creates its own callback undo entry. On render failure it
 * notifies the user and rethrows, which makes `executeAppAction` skip the undo entry
 * (nothing changed, so nothing to undo).
 */
export async function commitPitchEdit({
    clipId,
    segments,
    contour,
    retuneSpeedMs = 25,
    formantPreserve = false,
}: CommitPitchEditInput): Promise<{ status: 'conflict'; reason: string } | { status: 'no-write' } | void> {
    const targetClip = findPitchEditClip(clipId);

    if (!targetClip) {
        notifyUser("Can't commit the pitch edit: the audio clip is no longer in the project.", 'warning');
        return { status: 'no-write' };
    }
    const hasCachedAudio = targetClip.audioBufferId !== undefined && audioBufferCache.has(targetClip.audioBufferId);
    if (targetClip.fileId === undefined && !hasCachedAudio) {
        notifyUser(
            "Can't commit the pitch edit: the clip's audio is missing. It has no source file and no loaded audio.",
            'warning'
        );
        return { status: 'no-write' };
    }

    const projectId = getSettledProjectId();
    if (!projectId) {
        const error = new Error('Cannot commit pitch edit without a settled project identity');
        logger.error(error);
        notifyUser('Failed to commit pitch edit', 'error');
        throw error;
    }

    const operations = kneadClipOperations.read('commitPitchEdit');
    const rootIdentity = operations.captureRootIdentity();
    const originalFileId = targetClip.fileId;
    const originalAudioBufferId = targetClip.audioBufferId;
    function sourceIsCurrent(): boolean {
        const current = findPitchEditClip(clipId);
        return (
            resolveEligibleClipWriteTarget({ clipId }).status === 'eligible' &&
            operations.captureRootIdentity() === rootIdentity &&
            current?.fileId === originalFileId &&
            current.audioBufferId === originalAudioBufferId
        );
    }
    const renderInput = { segments, contour, retuneSpeedMs, formantPreserve };
    const outputAudioPath = pitchEditOutputAudioPath({
        projectId,
        clipId,
        sourceFileId: originalFileId,
        sourceAudioBufferId: originalAudioBufferId,
        ...renderInput,
    });
    const outputAudioBufferId = `audio-pitch:${outputAudioPath}`;

    // Audit CC-10 — both writes below happen after `await renderPitchEdit`, by
    // which point the action's storage transaction is no longer ambient.
    // Captured here, while it still is, so they rejoin the action's commit
    // instead of landing on their own frame — otherwise a rolled-back action
    // still left the clip pointing at the rendered file.
    const scope = captureAutomergeStorageTransactionScope();

    let renderFinished = false;
    try {
        const { renderedAudioBufferId } = await renderPitchEdit({
            inputAudioPath: originalFileId,
            outputAudioPath,
            outputAudioBufferId,
            audioBufferId: originalAudioBufferId,
            ...renderInput,
        });
        renderFinished = true;
        if (!sourceIsCurrent()) {
            return { status: 'conflict', reason: SOURCE_CHANGED_MESSAGE };
        }

        const didSwap = scope(() => {
            if (operations.captureRootIdentity() !== rootIdentity) {
                return false;
            }
            return operations.updateAudio(clipId, {
                kind: 'render',
                expectedFileId: originalFileId,
                expectedAudioBufferId: originalAudioBufferId,
                // Nothing writes a file for a clip that never had one, so it must not claim one.
                fileId: originalFileId === undefined ? undefined : outputAudioPath,
                audioBufferId: renderedAudioBufferId,
            });
        });
        if (!didSwap) {
            return { status: 'conflict', reason: SOURCE_CHANGED_MESSAGE };
        }

        // The rendered audio replaces the clip's audio, so the analysis that
        // produced this edit no longer describes it — contour and blobs both go.
        // The blobs especially: they are the live shift the Knead worklet applies,
        // and left standing over freshly baked audio they would apply the same
        // shift a second time. Only on success — the catch path rethrows before
        // this point and keeps the edit intact and re-committable.
        scope(() => clearClipPitchAnalysis(clipId));
        return undefined;
    } catch (error) {
        if (!renderFinished && !sourceIsCurrent()) {
            return { status: 'conflict', reason: SOURCE_CHANGED_MESSAGE };
        }
        // Surface the failure so a failed pitch commit does not look like success:
        // log through the project `logger` facade and notify the user. Rethrow so the
        // dispatch layer records no undo entry for an edit that never landed.
        logger.error(error instanceof Error ? error : new Error(String(error)));
        notifyUser('Failed to commit pitch edit', 'error');
        throw error;
    }
}
