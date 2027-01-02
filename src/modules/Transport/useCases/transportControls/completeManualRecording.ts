import { logger } from '#/infra/logger/appLogger';
import { getTrackStoreState, discardRecording, type startRecording } from '#/modules/Arrangement/useCases';
import {
    cacheAudioBuffer,
    getAudioContext,
    openCachedAudioBufferHold,
    type startAudioRecording,
} from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { samplesToBeat, secondsBetweenBeats, type TempoChange } from '../../models/TempoMap';
import { getTransportState } from '../../repositories/transport/getTransportState';
import { recoveredRecordingsScanState } from '../../stores/recoveredRecordingsStore';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { DEFAULT_TEMPO_BPM } from '../../stores/transportStore';

import { commitManualTake } from './commitManualTake';
import { commitPartialManualTake } from './commitPartialManualTake';
import { commitRecoveredAudioRecording } from './commitRecoveredAudioRecording';
import { formatPartialRecordingNotice } from './formatPartialRecordingNotice';
import { prepareManualCapture } from './prepareManualCapture';
import { recordingLifecycle } from './recordingLifecycle';

import type { createRecordingCaptureClocks } from './createRecordingCaptureClocks';

type CaptureClock = ReturnType<ReturnType<typeof createRecordingCaptureClocks>['create']>;

export type ManualTransportHold = {
    nativeOwned: boolean;
    isCountIn?: boolean;
    requestedAtContextSeconds: number | null;
    rolledAtContextSeconds: number | null;
    rollLeadBeats: number | null;
    rollTempoChanges: readonly TempoChange[] | null;
    rollDefaultTempo: number | null;
    captureStartSongSeconds: number | null;
    firstPassContextSeconds: number | null;
    endedAtContextSeconds: number | null;
};

type ManualRecordingTerminalInput = {
    result: Parameters<Parameters<typeof startAudioRecording>[1]>[0];
    recClip: ReturnType<typeof startRecording>[number] | undefined;
    totalLatencySec: number;
    transportHold: ManualTransportHold;
    captureClock: CaptureClock;
    admissionChanges: readonly TempoChange[];
    admissionTempo: number;
    nowContextSeconds: number;
    stillOwnsCaptureRoot: () => boolean;
};

function captureToRollSeconds(
    hold: ManualTransportHold,
    sourceContextSeconds: number,
    nowContextSeconds: number
): number {
    if (hold.requestedAtContextSeconds === null && hold.rolledAtContextSeconds === null) {
        return 0;
    }
    return (hold.rolledAtContextSeconds ?? hold.endedAtContextSeconds ?? nowContextSeconds) - sourceContextSeconds;
}

function preserveMissingManualClipPartial(
    result: Extract<ManualRecordingTerminalInput['result'], { kind: 'partial' }>
): void {
    notifyUser(
        formatPartialRecordingNotice({
            reason: result.reason,
            endBeat: null,
            durationSeconds: result.buffer.duration,
            mode: 'manual',
            storageOutcome: 'preserved-temp',
        }),
        'error'
    );
    void result.finalizeTempFile('preserve-for-recovery').then(() => {
        void recoveredRecordingsScanState.requestSilentScan?.();
        return undefined;
    });
}

function prepareManualNativeTerminal(
    input: ManualRecordingTerminalInput,
    result: Extract<ManualRecordingTerminalInput['result'], { kind: 'completed' | 'partial' }>,
    sampleZeroContextFrame: number
): ManualRecordingTerminalInput['recClip'] {
    let recClip = input.recClip;
    if (!recClip || !input.captureClock.nativeOwned) {
        return recClip;
    }
    const clock = input.captureClock;
    clock.freeze(sampleZeroContextFrame / result.sampleRate, result.buffer.duration);
    if (!clock.nativeHistory.isOwnerCurrent()) {
        if (result.kind === 'partial') {
            void result.finalizeTempFile('preserve-for-recovery');
            notifyUser(
                'Recording stopped — the project switched branches while the take was finishing, so it was not kept.',
                'warning'
            );
        }
        return undefined;
    }
    recClip =
        getTrackStoreState()
            ?.tracks.flatMap((track) => track.clips)
            .find((clip) => clip.id === recClip?.id) ?? recClip;
    if (clock.relocation && clock.nativeHistory.isProjectionKnown()) {
        return recClip;
    }
    const bufferId = `rec-${crypto.randomUUID()}`;
    const takeHold = openCachedAudioBufferHold();
    takeHold.retain(bufferId);
    cacheAudioBuffer({ buffer: result.buffer, bufferId });
    const endBeat = samplesToBeat(input.admissionChanges, result.buffer.duration, input.admissionTempo, 1);
    let recovery: ReturnType<typeof commitRecoveredAudioRecording>;
    if (result.kind === 'partial') {
        recovery = commitRecoveredAudioRecording(
            { ...recClip, audioBufferId: bufferId },
            endBeat,
            input.stillOwnsCaptureRoot,
            {
                partial: {
                    finalizeTempFile: result.finalizeTempFile,
                    reason: result.reason,
                    mode: 'manual',
                    durationSeconds: result.buffer.duration,
                },
            }
        );
    } else {
        recovery = commitRecoveredAudioRecording(
            { ...recClip, audioBufferId: bufferId },
            endBeat,
            input.stillOwnsCaptureRoot
        );
    }
    recovery
        .catch((error: unknown) => {
            logger.error(new Error('Recovered recording terminal failed', { cause: error }));
            notifyUser(
                'The recovered audio could not be added to this project. Keep the project open and try saving again.',
                'error'
            );
        })
        .finally(takeHold.release)
        .catch((error: unknown) => {
            logger.error(new Error('Recovered recording take release failed', { cause: error }));
        });
    return undefined;
}

function commitPartialUnknownClockTake(
    input: ManualRecordingTerminalInput,
    result: Extract<ManualRecordingTerminalInput['result'], { kind: 'partial' }>
): void {
    const { recClip, admissionChanges, admissionTempo, stillOwnsCaptureRoot } = input;
    if (!recClip) {
        preserveMissingManualClipPartial(result);
        return;
    }
    const bufferId = `rec-${crypto.randomUUID()}`;
    const takeHold = openCachedAudioBufferHold();
    takeHold.retain(bufferId);
    cacheAudioBuffer({ buffer: result.buffer, bufferId });
    void commitRecoveredAudioRecording(
        { ...recClip, audioBufferId: bufferId },
        samplesToBeat(admissionChanges, result.buffer.duration, admissionTempo, 1),
        stillOwnsCaptureRoot,
        {
            partial: {
                finalizeTempFile: result.finalizeTempFile,
                reason: result.reason,
                mode: 'manual',
                durationSeconds: result.buffer.duration,
            },
        }
    ).finally(takeHold.release);
}

function retireFailedManualRecording({
    recClip,
    stillOwnsCaptureRoot,
}: Pick<ManualRecordingTerminalInput, 'recClip' | 'stillOwnsCaptureRoot'>): void {
    if (recClip && stillOwnsCaptureRoot()) {
        discardRecording(recClip.id);
    }
    notifyUser(
        stillOwnsCaptureRoot()
            ? 'Recording failed — the partial take was discarded. Check your audio input and try again.'
            : 'Recording failed — the partial take was not kept on this branch.',
        'error'
    );
}

function computeManualRawOriginSeconds(input: {
    recClipStartBeat: number;
    rollLeadBeats: number;
    totalLatencySec: number;
    transportHold: ManualTransportHold;
    captureClock: CaptureClock;
    admissionChanges: readonly TempoChange[];
    admissionTempo: number;
    sampleZeroContextSeconds: number;
    nowContextSeconds: number;
}): number {
    const {
        recClipStartBeat,
        rollLeadBeats,
        totalLatencySec,
        transportHold,
        captureClock,
        admissionChanges,
        admissionTempo,
        sampleZeroContextSeconds,
        nowContextSeconds,
    } = input;
    const relocation = captureClock.relocation;
    if (relocation) {
        return relocation.songSeconds + sampleZeroContextSeconds - relocation.contextSeconds - totalLatencySec;
    }
    const offsetSeconds =
        totalLatencySec + captureToRollSeconds(transportHold, sampleZeroContextSeconds, nowContextSeconds);
    const captureStartBeat = recClipStartBeat - rollLeadBeats;
    const captureStartSeconds =
        transportHold.captureStartSongSeconds ??
        secondsBetweenBeats(admissionChanges, 0, captureStartBeat, admissionTempo);
    return captureStartSeconds - offsetSeconds;
}

function commitPreparedManualTake({
    prepared,
    recClip,
    result,
    sampleZeroContextFrame,
    totalLatencySec,
    stillOwnsCaptureRoot,
}: {
    prepared: Extract<ReturnType<typeof prepareManualCapture>, { kind: 'ready' }>;
    recClip: NonNullable<ManualRecordingTerminalInput['recClip']>;
    result: Extract<ManualRecordingTerminalInput['result'], { kind: 'completed' | 'partial' }>;
    sampleZeroContextFrame: number;
    totalLatencySec: number;
    stillOwnsCaptureRoot: () => boolean;
}): void {
    const { buffer: captureBuffer, trimSeconds, startBeat, exactEndBeat, audioOffsetBeats, capture } = prepared;
    const bufferId = `rec-${crypto.randomUUID()}`;
    const takeHold = openCachedAudioBufferHold();
    takeHold.retain(bufferId);
    cacheAudioBuffer({ buffer: captureBuffer, bufferId });
    const recordedClip = { ...recClip, audioBufferId: bufferId, startBeat, endBeat: exactEndBeat };
    if (audioOffsetBeats > 0) {
        recordedClip.audioOffsetBeats = audioOffsetBeats;
    }
    const captureEvidence = {
        ...capture,
        sourceContextOriginSeconds: sampleZeroContextFrame / result.sampleRate - totalLatencySec + trimSeconds,
        sourceDurationSeconds: captureBuffer.duration,
    };
    let commitPromise: Promise<void | 'refused'>;
    if (result.kind === 'partial') {
        commitPromise = commitPartialManualTake({
            recordedClip,
            captureEvidence,
            bufferId,
            reason: result.reason,
            endBeat: exactEndBeat,
            durationSeconds: captureBuffer.duration,
            stillOwnsCaptureRoot,
            finalizeTempFile: result.finalizeTempFile,
        });
    } else {
        commitPromise = commitManualTake(recordedClip, captureEvidence, stillOwnsCaptureRoot);
    }
    recordingLifecycle.trackCommit(commitPromise.finally(takeHold.release));
}

function maybeNotifyLateCountInStart(input: {
    transportHold: ManualTransportHold;
    preparedStartBeat: number;
    recClipStartBeat: number;
    rollLeadBeats: number;
    rawOriginSeconds: number;
    tempoChanges: readonly TempoChange[];
    defaultTempo: number;
}): void {
    const {
        transportHold,
        preparedStartBeat,
        recClipStartBeat,
        rollLeadBeats,
        rawOriginSeconds,
        tempoChanges,
        defaultTempo,
    } = input;
    if (!transportHold.isCountIn) {
        return;
    }
    const expectedStartSeconds = secondsBetweenBeats(tempoChanges, 0, recClipStartBeat, defaultTempo);
    if (
        preparedStartBeat > recClipStartBeat + 0.001 ||
        (rollLeadBeats === 0 && rawOriginSeconds - expectedStartSeconds > 0.01)
    ) {
        notifyUser('Audio input opened late — the take starts where audio capture began.', 'warning');
    }
}

function placeAndCommitOwnedTake(
    input: ManualRecordingTerminalInput,
    result: Extract<ManualRecordingTerminalInput['result'], { kind: 'completed' | 'partial' }>,
    recClip: NonNullable<ManualRecordingTerminalInput['recClip']>,
    sampleZeroContextFrame: number
): void {
    const {
        totalLatencySec,
        transportHold,
        captureClock,
        admissionChanges,
        admissionTempo,
        nowContextSeconds,
        stillOwnsCaptureRoot,
    } = input;
    const transport = getTransportState();
    const defaultTempo = transport?.tempo ?? DEFAULT_TEMPO_BPM;
    const tempoChanges = tempoMapStore.value?.changes ?? [];
    const rollLeadBeats = transportHold.rollLeadBeats ?? 0;
    const sampleZeroContextSeconds = sampleZeroContextFrame / result.sampleRate;
    if (!captureClock.frozen) {
        captureClock.freeze(sampleZeroContextSeconds);
    }
    const rawOriginSeconds = computeManualRawOriginSeconds({
        recClipStartBeat: recClip.startBeat,
        rollLeadBeats,
        totalLatencySec,
        transportHold,
        captureClock,
        admissionChanges,
        admissionTempo,
        sampleZeroContextSeconds,
        nowContextSeconds,
    });

    const prepared = prepareManualCapture({
        buffer: result.buffer,
        clipId: recClip.id,
        recordPointBeat: recClip.startBeat,
        rollLeadBeats,
        originSeconds: rawOriginSeconds,
        tempoChanges,
        defaultTempo,
        audioContext: getAudioContext(),
        captureClock,
        hold: transportHold,
        sampleZeroContextSeconds,
        admissionChanges,
        admissionTempo,
    });
    if (prepared.kind === 'discard') {
        if (result.kind === 'partial') {
            void result.finalizeTempFile('committed');
        }
        notifyUser(prepared.warning, 'warning');
        discardRecording(recClip.id);
        return;
    }

    maybeNotifyLateCountInStart({
        transportHold,
        preparedStartBeat: prepared.startBeat,
        recClipStartBeat: recClip.startBeat,
        rollLeadBeats,
        rawOriginSeconds,
        tempoChanges,
        defaultTempo,
    });

    commitPreparedManualTake({
        prepared,
        recClip,
        result,
        sampleZeroContextFrame,
        totalLatencySec,
        stillOwnsCaptureRoot,
    });
}

/** Settle a manual recording terminal callback, placing completed or partial audio on the timeline. */
export function completeManualRecording(input: ManualRecordingTerminalInput): void {
    const { result, stillOwnsCaptureRoot } = input;
    if (result.kind === 'failed') {
        retireFailedManualRecording(input);
        return;
    }
    if (!stillOwnsCaptureRoot()) {
        if (result.kind === 'partial') {
            void result.finalizeTempFile('preserve-for-recovery');
        }
        notifyUser(
            'Recording stopped — the project switched branches while the take was finishing, so it was not kept.',
            'warning'
        );
        return;
    }
    if (result.kind === 'partial' && result.sampleZeroContextFrame === null) {
        commitPartialUnknownClockTake(input, result);
        return;
    }
    const sampleZeroContextFrame = result.sampleZeroContextFrame;
    if (sampleZeroContextFrame === null) {
        return;
    }
    const recClip = prepareManualNativeTerminal(input, result, sampleZeroContextFrame);
    if (!recClip) {
        if (result.kind === 'partial' && !input.recClip) {
            preserveMissingManualClipPartial(result);
        }
        return;
    }
    placeAndCommitOwnedTake(input, result, recClip, sampleZeroContextFrame);
}
