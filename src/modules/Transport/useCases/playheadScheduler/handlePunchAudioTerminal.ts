import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { commitRecording, discardRecording, startRecording } from '#/modules/Arrangement/useCases';
import {
    cacheAudioBuffer,
    openCachedAudioBufferHold,
    type startAudioRecording,
} from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { beatAtSecondsFromAnchor, type TempoChange } from '../../models/TempoMap';
import { commitRecoveredAudioRecording } from '../transportControls/commitRecoveredAudioRecording';
import { createRecordingCaptureClocks } from '../transportControls/createRecordingCaptureClocks';
import { recordingLifecycle } from '../transportControls/recordingLifecycle';

import { commitPartialPunchedTake } from './commitPartialPunchedTake';

type RecordingClip = ReturnType<typeof startRecording>[number];
type CaptureClocks = ReturnType<typeof createRecordingCaptureClocks>;
type AudioTerminalResult = Parameters<Parameters<typeof startAudioRecording>[1]>[0];

export type PunchAudioTrackAdmission = {
    trackId: string;
    inputId: string | null;
    recClip: RecordingClip | undefined;
    retireCommit: () => void;
    latencySeconds: number;
    captureClock: ReturnType<CaptureClocks['create']>;
    captureAnchor: {
        provisionalStartBeat: number;
        songSeconds: number;
        contextSeconds: number;
        latencySeconds: number;
    } | null;
    recordingStopsAtAdmission: number;
};

function ownsAudioCapture(
    captureClocks: CaptureClocks,
    captureClock: PunchAudioTrackAdmission['captureClock']
): boolean {
    return captureClocks.isOwnerCurrent() && captureClock.nativeHistory.isOwnerCurrent();
}

function handlePunchedCommitFailure(error: unknown, recordedClipId: string, ownsCapture: () => boolean): void {
    if (error instanceof Error && error.name === 'RecordingCommitOwnershipRefusal') {
        notifyUser('Recording changed while it was finishing; your current edit was kept.', 'warning');
        return;
    }
    if (error instanceof Error && error.name === 'RecordingRootMovedRefusal') {
        notifyUser('Punch-in recording stopped — the take was not kept on this branch.', 'warning');
        return;
    }
    logger.error(new Error('Punch-in recording commit failed', { cause: error }));
    if (ownsCapture()) {
        notifyUser('Punch-in recording failed — the take was discarded. Try recording again.', 'error');
        discardRecording(recordedClipId);
        return;
    }
    notifyUser('Punch-in recording failed — the take was not kept on this branch.', 'error');
}

function commitUndatedPunchTake(input: {
    recClip: RecordingClip;
    bufferId: string;
    buffer: AudioBuffer;
    changes: readonly TempoChange[];
    tempo: number;
    ownsCapture: () => boolean;
    takeHold?: ReturnType<typeof openCachedAudioBufferHold>;
    partial?: {
        reason: Extract<AudioTerminalResult, { kind: 'partial' }>['reason'];
        finalizeTempFile: Extract<AudioTerminalResult, { kind: 'partial' }>['finalizeTempFile'];
    };
}): void {
    const { recClip, bufferId, buffer, changes, tempo, ownsCapture, takeHold, partial } = input;
    const endBeat = beatAtSecondsFromAnchor(changes, 0, buffer.duration, tempo);
    const recovery = partial
        ? commitRecoveredAudioRecording({ ...recClip, audioBufferId: bufferId }, endBeat, ownsCapture, {
              partial: {
                  finalizeTempFile: partial.finalizeTempFile,
                  reason: partial.reason,
                  mode: 'punch',
                  durationSeconds: buffer.duration,
              },
          })
        : commitRecoveredAudioRecording({ ...recClip, audioBufferId: bufferId }, endBeat, ownsCapture);
    if (takeHold) {
        void recovery.finally(takeHold.release);
    }
}

function finalizePunchedAudioClip(input: {
    changes: readonly TempoChange[];
    tempo: number;
    captureClocks: CaptureClocks;
    admission: PunchAudioTrackAdmission;
    recClip: RecordingClip;
    bufferId: string;
    buffer: AudioBuffer;
    sampleZeroContextSeconds: number;
    takeHold?: ReturnType<typeof openCachedAudioBufferHold>;
    partial?: {
        reason: Extract<AudioTerminalResult, { kind: 'partial' }>['reason'];
        finalizeTempFile: Extract<AudioTerminalResult, { kind: 'partial' }>['finalizeTempFile'];
    };
}): void {
    const { changes, tempo, captureClocks, admission, recClip, bufferId, buffer, sampleZeroContextSeconds, takeHold, partial } =
        input;
    const liveClip = trackStore.value?.tracks.flatMap((time) => time.clips).find((clip) => clip.id === recClip.id);
    const finalizedClip = liveClip ?? recClip;
    const occurrence = admission.captureClock.relocation ?? admission.captureAnchor;
    const ownsCapture = (): boolean => ownsAudioCapture(captureClocks, admission.captureClock);
    if (!occurrence) {
        commitUndatedPunchTake({ recClip, bufferId, buffer, changes, tempo, ownsCapture, takeHold, partial });
        return;
    }
    const mediaOriginSeconds =
        occurrence.songSeconds + sampleZeroContextSeconds - occurrence.contextSeconds - admission.latencySeconds;
    const lastGoodEndBeat = beatAtSecondsFromAnchor(changes, 0, mediaOriginSeconds + buffer.duration, tempo);
    const endBeat = partial
        ? finalizedClip.endBeat > finalizedClip.startBeat
            ? Math.min(finalizedClip.endBeat, lastGoodEndBeat)
            : lastGoodEndBeat
        : finalizedClip.endBeat;
    const recordedClip = { ...finalizedClip, audioBufferId: bufferId, endBeat };
    const capture = {
        provisionalStartBeat: admission.captureAnchor
            ? admission.captureAnchor.provisionalStartBeat
            : finalizedClip.startBeat,
        sourceContextOriginSeconds: sampleZeroContextSeconds - admission.latencySeconds,
        mediaOriginSeconds,
    };
    if (partial) {
        const commitPromise = commitPartialPunchedTake({
            recordedClip,
            captureEvidence: { ...capture, sourceDurationSeconds: buffer.duration },
            bufferId,
            reason: partial.reason,
            endBeat,
            durationSeconds: buffer.duration,
            ownsCapture,
            finalizeTempFile: partial.finalizeTempFile,
        });
        recordingLifecycle.trackCommit(takeHold ? commitPromise.finally(takeHold.release) : commitPromise);
        return;
    }
    recordingLifecycle.trackCommit(
        commitRecording(
            recordedClip,
            { ...capture, sourceDurationSeconds: buffer.duration },
            { shouldExecute: ownsCapture }
        ).catch((error: unknown) => {
            handlePunchedCommitFailure(error, recordedClip.id, ownsCapture);
        })
    );
}

/** Handle a completed, partial, or failed punch-in audio capture terminal. */
export function handlePunchAudioTerminal(input: {
    changes: readonly TempoChange[];
    tempo: number;
    captureClocks: CaptureClocks;
    admission: PunchAudioTrackAdmission;
    result: AudioTerminalResult;
}): void {
    const { changes, tempo, captureClocks, admission, result } = input;
    captureClocks.remove(admission.trackId);
    const ownsCapture = (): boolean => ownsAudioCapture(captureClocks, admission.captureClock);
    if (!ownsCapture()) {
        admission.retireCommit();
        if (result.kind === 'partial') {
            void result.finalizeTempFile('preserve-for-recovery');
        }
        notifyUser('Punch-in recording stopped — the take was not kept on this branch.', 'warning');
        return;
    }
    if (result.kind === 'failed') {
        admission.retireCommit();
        notifyUser('Punch-in recording failed — the partial take was discarded.', 'error');
        if (admission.recClip) {
            discardRecording(admission.recClip.id);
        }
        return;
    }
    const { buffer } = result;
    const bufferId = `rec-${crypto.randomUUID()}`;
    const takeHold = result.kind === 'partial' ? openCachedAudioBufferHold() : undefined;
    takeHold?.retain(bufferId);
    cacheAudioBuffer({ buffer, bufferId });
    const recClip = admission.recClip;
    const partial =
        result.kind === 'partial' ? { reason: result.reason, finalizeTempFile: result.finalizeTempFile } : undefined;
    if (result.kind === 'partial' && result.sampleZeroContextFrame === null) {
        if (!recClip) {
            admission.retireCommit();
            takeHold?.release();
            void result.finalizeTempFile('preserve-for-recovery');
            return;
        }
        commitUndatedPunchTake({ recClip, bufferId, buffer, changes, tempo, ownsCapture, takeHold, partial });
        return;
    }
    const sampleZeroContextFrame = result.sampleZeroContextFrame;
    if (sampleZeroContextFrame === null) {
        takeHold?.release();
        return;
    }
    const sampleZeroContextSeconds = sampleZeroContextFrame / result.sampleRate;
    if (admission.captureClock.nativeOwned || !admission.captureClock.frozen) {
        admission.captureClock.freeze(sampleZeroContextSeconds, buffer.duration);
    }
    if (
        recClip &&
        admission.captureClock.nativeOwned &&
        (!admission.captureClock.nativeHistory.isProjectionKnown() || !admission.captureClock.relocation)
    ) {
        commitUndatedPunchTake({ recClip, bufferId, buffer, changes, tempo, ownsCapture, takeHold, partial });
        return;
    }
    if (!recClip) {
        takeHold?.release();
        if (partial) {
            void partial.finalizeTempFile('preserve-for-recovery');
        }
        return;
    }
    finalizePunchedAudioClip({
        changes,
        tempo,
        captureClocks,
        admission,
        recClip,
        bufferId,
        buffer,
        sampleZeroContextSeconds,
        takeHold,
        partial,
    });
}
