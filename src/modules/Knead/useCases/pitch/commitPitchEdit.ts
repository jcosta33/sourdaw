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

import { findPitchEditClip, type PitchEditClip } from './findPitchEditClip';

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

type CommitPitchEditResult = { status: 'conflict'; reason: string } | { status: 'no-write' } | void;

type PitchCommitCheck =
    { status: 'blocked'; warning: string } | { status: 'ready'; clip: PitchEditClip; projectId: string };

/** What a render was started against, read again before its result is written. */
type PendingPitchCommit = {
    clipId: string;
    clip: PitchEditClip;
    operations: ReturnType<typeof kneadClipOperations.read>;
    rootIdentity: string;
    refusalBeforeRender: string | null;
};

type PitchRender = {
    outputAudioPath: string;
    renderedAudioBufferId: string;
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

const CLIP_GONE_MESSAGE = "Can't commit the pitch edit: the audio clip is no longer in the project.";
const AUDIO_MISSING_MESSAGE =
    "Can't commit the pitch edit: the clip's audio is missing. It has no source file and no loaded audio.";
const PROJECT_CHANGED_MESSAGE = "The pitch edit wasn't committed: the project changed while it was rendering.";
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

/** What stops a commit before anything is rendered. */
function checkPitchCommit(clipId: string): PitchCommitCheck {
    const clip = findPitchEditClip(clipId);
    if (!clip) {
        return { status: 'blocked', warning: CLIP_GONE_MESSAGE };
    }
    const hasCachedAudio = clip.audioBufferId !== undefined && audioBufferCache.has(clip.audioBufferId);
    if (clip.fileId === undefined && !hasCachedAudio) {
        return { status: 'blocked', warning: AUDIO_MISSING_MESSAGE };
    }

    const projectId = getSettledProjectId();
    if (!projectId) {
        const error = new Error('Cannot commit pitch edit without a settled project identity');
        logger.error(error);
        notifyUser('Failed to commit pitch edit', 'error');
        throw error;
    }
    return { status: 'ready', clip, projectId };
}

/** Why the source a render started from is no longer the one to write to, or null. */
function findObsoleteReason({ clipId, clip, operations, rootIdentity }: PendingPitchCommit): string | null {
    const current = findPitchEditClip(clipId);
    if (!current) {
        return CLIP_GONE_MESSAGE;
    }
    if (operations.captureRootIdentity() !== rootIdentity) {
        return PROJECT_CHANGED_MESSAGE;
    }
    const isSameSource = current.fileId === clip.fileId && current.audioBufferId === clip.audioBufferId;
    if (!isSameSource || resolveEligibleClipWriteTarget({ clipId }).status !== 'eligible') {
        return SOURCE_CHANGED_MESSAGE;
    }
    return null;
}

/** A replayed commit starts on an already protected clip and still writes, as other replays do. */
function findArrivedProtectionReason({ clipId, operations, refusalBeforeRender }: PendingPitchCommit): string | null {
    if (refusalBeforeRender !== null) {
        return null;
    }
    const refusal = operations.findWriteRefusal(clipId);
    if (refusal === null) {
        return null;
    }
    return `The pitch edit wasn't committed: ${refusal}.`;
}

function applyPitchRender(
    pending: PendingPitchCommit,
    scope: ReturnType<typeof captureAutomergeStorageTransactionScope>,
    { outputAudioPath, renderedAudioBufferId }: PitchRender
): CommitPitchEditResult {
    const reason = findObsoleteReason(pending) ?? findArrivedProtectionReason(pending);
    if (reason !== null) {
        return { status: 'conflict', reason };
    }

    const { clipId, clip, operations, rootIdentity } = pending;
    const didSwap = scope(() => {
        if (operations.captureRootIdentity() !== rootIdentity) {
            return false;
        }
        return operations.updateAudio(clipId, {
            kind: 'render',
            expectedFileId: clip.fileId,
            expectedAudioBufferId: clip.audioBufferId,
            // Nothing writes a file for a clip that never had one, so it must not claim one.
            fileId: clip.fileId === undefined ? undefined : outputAudioPath,
            audioBufferId: renderedAudioBufferId,
        });
    });
    if (!didSwap) {
        return { status: 'conflict', reason: findObsoleteReason(pending) ?? SOURCE_CHANGED_MESSAGE };
    }

    // The rendered audio replaces the clip's audio, so the analysis that
    // produced this edit no longer describes it — contour and blobs both go.
    // The blobs especially: they are the live shift the Knead worklet applies,
    // and left standing over freshly baked audio they would apply the same
    // shift a second time. Only on success — a failure throws before this
    // point and keeps the edit intact and re-committable.
    scope(() => clearClipPitchAnalysis(clipId));
    return undefined;
}

/** Surface the failure so a failed pitch commit does not look like success, and rethrow
 *  so the dispatch layer records no undo entry for an edit that never landed. */
function reportCommitFailure(error: unknown): never {
    logger.error(error instanceof Error ? error : new Error(String(error)));
    notifyUser('Failed to commit pitch edit', 'error');
    throw error;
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
}: CommitPitchEditInput): Promise<CommitPitchEditResult> {
    const check = checkPitchCommit(clipId);
    if (check.status === 'blocked') {
        notifyUser(check.warning, 'warning');
        return { status: 'no-write' };
    }

    const { clip, projectId } = check;
    const operations = kneadClipOperations.read('commitPitchEdit');
    const pending: PendingPitchCommit = {
        clipId,
        clip,
        operations,
        rootIdentity: operations.captureRootIdentity(),
        refusalBeforeRender: operations.findWriteRefusal(clipId),
    };
    const renderInput = { segments, contour, retuneSpeedMs, formantPreserve };
    const outputAudioPath = pitchEditOutputAudioPath({
        projectId,
        clipId,
        sourceFileId: clip.fileId,
        sourceAudioBufferId: clip.audioBufferId,
        ...renderInput,
    });

    // Audit CC-10 — the writes happen after `await renderPitchEdit`, by which
    // point the action's storage transaction is no longer ambient. Captured
    // here, while it still is, so they rejoin the action's commit instead of
    // landing on their own frame — otherwise a rolled-back action still left
    // the clip pointing at the rendered file.
    const scope = captureAutomergeStorageTransactionScope();

    let renderedAudioBufferId: string;
    try {
        ({ renderedAudioBufferId } = await renderPitchEdit({
            inputAudioPath: clip.fileId,
            outputAudioPath,
            outputAudioBufferId: `audio-pitch:${outputAudioPath}`,
            audioBufferId: clip.audioBufferId,
            ...renderInput,
        }));
    } catch (error) {
        const reason = findObsoleteReason(pending);
        if (reason !== null) {
            return { status: 'conflict', reason };
        }
        return reportCommitFailure(error);
    }

    try {
        return applyPitchRender(pending, scope, { outputAudioPath, renderedAudioBufferId });
    } catch (error) {
        return reportCommitFailure(error);
    }
}
