import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { commitRecording, discardRecording, type startRecording } from '#/modules/Arrangement/useCases';
import { cacheAudioBuffer, openCachedAudioBufferHold, type startAudioRecording } from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { beatAtSecondsFromAnchor, secondsBetweenBeats, type TempoChange } from '../../models/TempoMap';
import { recoveredRecordingsScanState } from '../../stores/recoveredRecordingsStore';
import { commitRecoveredAudioRecording } from '../transportControls/commitRecoveredAudioRecording';
import { formatPartialRecordingNotice } from '../transportControls/formatPartialRecordingNotice';
import { recordingLifecycle } from '../transportControls/recordingLifecycle';

import { commitPartialPunchedTake } from './commitPartialPunchedTake';

import type { createRecordingCaptureClocks } from '../transportControls/createRecordingCaptureClocks';

type RecordingClip = ReturnType<typeof startRecording>[number];
type CaptureClocks = ReturnType<typeof createRecordingCaptureClocks>;
type AudioTerminalResult = Parameters<Parameters<typeof startAudioRecording>[1]>[0];
type PartialInfo = {
    reason: Extract<AudioTerminalResult, { kind: 'partial' }>['reason'];
    finalizeTempFile: Extract<AudioTerminalResult, { kind: 'partial' }>['finalizeTempFile'];
};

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
    alreadyNotifiedPrearmFailure?: boolean;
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
    partial?: PartialInfo;
}): void {
    const { recClip, bufferId, buffer, changes, tempo, ownsCapture, takeHold, partial } = input;
    const endBeat = beatAtSecondsFromAnchor(changes, 0, buffer.duration, tempo);
    let recovery: ReturnType<typeof commitRecoveredAudioRecording>;
    if (partial) {
        recovery = commitRecoveredAudioRecording({ ...recClip, audioBufferId: bufferId }, endBeat, ownsCapture, {
            partial: {
                finalizeTempFile: partial.finalizeTempFile,
                reason: partial.reason,
                mode: 'punch',
                durationSeconds: buffer.duration,
            },
        });
    } else {
        recovery = commitRecoveredAudioRecording({ ...recClip, audioBufferId: bufferId }, endBeat, ownsCapture);
    }
    if (takeHold) {
        void recovery.finally(takeHold.release);
    }
}

function resolvePunchedEndBeat(
    finalizedClip: RecordingClip,
    lastGoodEndBeat: number,
    partial: PartialInfo | undefined
): number | undefined {
    const existingEndBeat: number | undefined = finalizedClip.endBeat;
    if (!partial) {
        return existingEndBeat;
    }
    if (typeof existingEndBeat === 'number' && existingEndBeat > finalizedClip.startBeat) {
        return Math.min(existingEndBeat, lastGoodEndBeat);
    }
    return lastGoodEndBeat;
}

function resolvePunchedStartBeat(input: {
    effectiveChanges: readonly TempoChange[];
    effectiveTempo: number;
    finalizedClip: RecordingClip;
    mediaOriginSeconds: number;
    endBeat: number | undefined;
    admission: PunchAudioTrackAdmission;
    takeHold?: ReturnType<typeof openCachedAudioBufferHold>;
    partial?: PartialInfo;
}): number | null {
    const {
        effectiveChanges,
        effectiveTempo,
        finalizedClip,
        mediaOriginSeconds,
        endBeat,
        admission,
        takeHold,
        partial,
    } = input;
    if (typeof endBeat !== 'number' || endBeat <= finalizedClip.startBeat) {
        return finalizedClip.startBeat;
    }
    const expectedStartSeconds = secondsBetweenBeats(effectiveChanges, 0, finalizedClip.startBeat, effectiveTempo);
    if (!Number.isFinite(mediaOriginSeconds) || mediaOriginSeconds - expectedStartSeconds <= 0.01) {
        return finalizedClip.startBeat;
    }
    const audioStartBeat = beatAtSecondsFromAnchor(effectiveChanges, 0, mediaOriginSeconds, effectiveTempo);
    if (audioStartBeat >= endBeat) {
        if (partial) {
            void partial.finalizeTempFile('committed');
        }
        takeHold?.release();
        admission.retireCommit();
        notifyUser('Audio input was not ready in time for the punch-in — no audio was captured.', 'warning');
        discardRecording(finalizedClip.id);
        return null;
    }
    notifyUser('Audio input opened late — the take starts where audio capture began.', 'warning');
    return audioStartBeat;
}

function dispatchPunchedAudioCommit(input: {
    recordedClip: RecordingClip & { audioBufferId: string };
    captureEvidence: {
        provisionalStartBeat: number;
        sourceContextOriginSeconds: number;
        mediaOriginSeconds: number;
        sourceDurationSeconds: number;
    };
    bufferId: string;
    endBeat: number;
    durationSeconds: number;
    ownsCapture: () => boolean;
    takeHold?: ReturnType<typeof openCachedAudioBufferHold>;
    partial?: PartialInfo;
}): void {
    const { recordedClip, captureEvidence, bufferId, endBeat, durationSeconds, ownsCapture, takeHold, partial } = input;
    if (partial) {
        const commitPromise = commitPartialPunchedTake({
            recordedClip,
            captureEvidence,
            bufferId,
            reason: partial.reason,
            endBeat,
            durationSeconds,
            ownsCapture,
            finalizeTempFile: partial.finalizeTempFile,
        });
        recordingLifecycle.trackCommit(takeHold ? commitPromise.finally(takeHold.release) : commitPromise);
        return;
    }
    recordingLifecycle.trackCommit(
        commitRecording(recordedClip, captureEvidence, { shouldExecute: ownsCapture }).catch((error: unknown) => {
            handlePunchedCommitFailure(error, recordedClip.id, ownsCapture);
        })
    );
}

function buildRecordedPunchedClip(
    finalizedClip: RecordingClip,
    bufferId: string,
    startBeat: number,
    endBeat: number | undefined
): RecordingClip & { audioBufferId: string } {
    const recordedClip: RecordingClip & { audioBufferId: string } = {
        ...finalizedClip,
        audioBufferId: bufferId,
    };
    if (startBeat !== finalizedClip.startBeat) {
        recordedClip.startBeat = startBeat;
    }
    if (endBeat !== undefined) {
        recordedClip.endBeat = endBeat;
    }
    return recordedClip;
}

function computePunchedTimingContext(input: {
    changes: readonly TempoChange[];
    tempo: number;
    admission: PunchAudioTrackAdmission;
    recClip: RecordingClip;
    occurrence: { songSeconds: number; contextSeconds: number };
    bufferDuration: number;
    sampleZeroContextSeconds: number;
    partial?: PartialInfo;
}): {
    finalizedClip: RecordingClip;
    effectiveChanges: readonly TempoChange[];
    effectiveTempo: number;
    mediaOriginSeconds: number;
    lastGoodEndBeat: number;
    endBeat: number | undefined;
} {
    const { recClip, admission, occurrence, changes, tempo, bufferDuration, sampleZeroContextSeconds, partial } = input;
    const liveClip = trackStore.value?.tracks.flatMap((time) => time.clips).find((clip) => clip.id === recClip.id);
    const finalizedClip = liveClip ?? recClip;
    const tempoSnapshot = admission.captureClock.relocation?.tempoSnapshot;
    const effectiveChanges = tempoSnapshot?.changes ?? changes;
    const effectiveTempo = tempoSnapshot?.defaultTempo ?? tempo;
    const mediaOriginSeconds =
        occurrence.songSeconds + sampleZeroContextSeconds - occurrence.contextSeconds - admission.latencySeconds;
    const lastGoodEndBeat = beatAtSecondsFromAnchor(
        effectiveChanges,
        0,
        mediaOriginSeconds + bufferDuration,
        effectiveTempo
    );
    const endBeat = resolvePunchedEndBeat(finalizedClip, lastGoodEndBeat, partial);
    return { finalizedClip, effectiveChanges, effectiveTempo, mediaOriginSeconds, lastGoodEndBeat, endBeat };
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
    partial?: PartialInfo;
}): void {
    const {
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
    } = input;
    const occurrence = admission.captureClock.relocation ?? admission.captureAnchor;
    function ownsCapture(): boolean {
        return ownsAudioCapture(captureClocks, admission.captureClock);
    }
    if (!occurrence) {
        commitUndatedPunchTake({ recClip, bufferId, buffer, changes, tempo, ownsCapture, takeHold, partial });
        return;
    }
    const { finalizedClip, effectiveChanges, effectiveTempo, mediaOriginSeconds, lastGoodEndBeat, endBeat } =
        computePunchedTimingContext({
            changes,
            tempo,
            admission,
            recClip,
            occurrence,
            bufferDuration: buffer.duration,
            sampleZeroContextSeconds,
            partial,
        });
    const startBeat = resolvePunchedStartBeat({
        effectiveChanges,
        effectiveTempo,
        finalizedClip,
        mediaOriginSeconds,
        endBeat,
        admission,
        takeHold,
        partial,
    });
    if (startBeat === null) {
        return;
    }
    const recordedClip = buildRecordedPunchedClip(finalizedClip, bufferId, startBeat, endBeat);
    const capture = {
        provisionalStartBeat: admission.captureAnchor
            ? admission.captureAnchor.provisionalStartBeat
            : finalizedClip.startBeat,
        sourceContextOriginSeconds: sampleZeroContextSeconds - admission.latencySeconds,
        mediaOriginSeconds,
    };
    dispatchPunchedAudioCommit({
        recordedClip,
        captureEvidence: { ...capture, sourceDurationSeconds: buffer.duration },
        bufferId,
        endBeat: endBeat ?? lastGoodEndBeat,
        durationSeconds: buffer.duration,
        ownsCapture,
        takeHold,
        partial,
    });
}

function preserveMissingClipPartial(
    admission: PunchAudioTrackAdmission,
    partial: PartialInfo,
    durationSeconds: number
): void {
    admission.retireCommit();
    notifyUser(
        formatPartialRecordingNotice({
            reason: partial.reason,
            endBeat: null,
            durationSeconds,
            mode: 'punch',
            storageOutcome: 'preserved-temp',
        }),
        'error'
    );
    void partial.finalizeTempFile('preserve-for-recovery').then(() => {
        void recoveredRecordingsScanState.requestSilentScan?.();
        return undefined;
    });
}

function requiresUndatedNativeRecovery(captureClock: PunchAudioTrackAdmission['captureClock']): boolean {
    return captureClock.nativeOwned && (!captureClock.nativeHistory.isProjectionKnown() || !captureClock.relocation);
}

function cacheAndDeliverCapturedPunch(input: {
    changes: readonly TempoChange[];
    tempo: number;
    captureClocks: CaptureClocks;
    admission: PunchAudioTrackAdmission;
    recClip: RecordingClip;
    result: Extract<AudioTerminalResult, { kind: 'completed' | 'partial' }>;
    ownsCapture: () => boolean;
}): void {
    const { changes, tempo, captureClocks, admission, recClip, result, ownsCapture } = input;
    const { buffer } = result;
    const bufferId = `rec-${crypto.randomUUID()}`;
    const takeHold = result.kind === 'partial' ? openCachedAudioBufferHold() : undefined;
    takeHold?.retain(bufferId);
    cacheAudioBuffer({ buffer, bufferId });
    const partial: PartialInfo | undefined =
        result.kind === 'partial' ? { reason: result.reason, finalizeTempFile: result.finalizeTempFile } : undefined;

    const sampleZeroContextFrame = result.sampleZeroContextFrame;
    if (sampleZeroContextFrame === null) {
        if (partial) {
            commitUndatedPunchTake({ recClip, bufferId, buffer, changes, tempo, ownsCapture, takeHold, partial });
        } else {
            takeHold?.release();
        }
        return;
    }
    const sampleZeroContextSeconds = sampleZeroContextFrame / result.sampleRate;
    if (admission.captureClock.nativeOwned || !admission.captureClock.frozen) {
        admission.captureClock.freeze(sampleZeroContextSeconds, buffer.duration);
    }
    if (requiresUndatedNativeRecovery(admission.captureClock)) {
        commitUndatedPunchTake({ recClip, bufferId, buffer, changes, tempo, ownsCapture, takeHold, partial });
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
    function ownsCapture(): boolean {
        return ownsAudioCapture(captureClocks, admission.captureClock);
    }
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
    const recClip = admission.recClip;
    if (!recClip) {
        if (result.kind === 'partial') {
            preserveMissingClipPartial(
                admission,
                { reason: result.reason, finalizeTempFile: result.finalizeTempFile },
                result.buffer.duration
            );
        }
        return;
    }
    cacheAndDeliverCapturedPunch({ changes, tempo, captureClocks, admission, recClip, result, ownsCapture });
}
