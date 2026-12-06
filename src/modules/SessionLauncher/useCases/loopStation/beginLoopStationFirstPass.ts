import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { getAllTracks } from '#/modules/Arrangement/useCases';
import {
    cacheAudioBuffer,
    getAudioContext,
    getCompensationDelay,
    openCachedAudioBufferHold,
    startLoopStationCapture,
} from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { DEFAULT_TEMPO_BPM, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { beatAtSecondsFromAnchor } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getNextLayerId } from '../../repositories/loopStationIdCounter/getNextLayerId';

import { loopSlotAudio, type LoopSlotCapture } from './loopSlotAudio';
import { prepareCapturedLoop } from './prepareCapturedLoop';
import { stopSlot } from './stopSlot';
import { triggerSlot } from './triggerSlot';
import { updateLoopSlot } from './updateLoopSlot';

import type { LoopSlot } from '../../stores/loopStationStore';

type CaptureHandle = ReturnType<typeof startLoopStationCapture>;
type FirstFrame = Awaited<CaptureHandle['firstFrame']>;
type CompletedCapture = Extract<Awaited<CaptureHandle['terminal']>, { kind: 'completed' }>;
type FirstPassTiming = {
    context: AudioContext;
    playbackDelay: number;
    anchorBeat: number;
    tempo: number;
    tempoChanges: Parameters<typeof beatAtSecondsFromAnchor>[0];
};

export const beginLoopStationFirstPass = inject({ startCapture: startLoopStationCapture })(
    ({ startCapture }) =>
        function beginLoopStationFirstPass(slot: LoopSlot): void {
            if (loopSlotAudio.has(slot.id)) {
                return;
            }
            const track = findArmedAudioTrack(slot.trackId);
            if (!track) {
                notifyUser('Arm an audio track to record a loop.', 'warning');
                return;
            }
            const root = captureProjectRootIdentity();
            const transport = transportStore.value;
            const anchorBeat = transport?.playheadPosition ?? 0;
            const tempo = transport?.tempo ?? DEFAULT_TEMPO_BPM;
            const tempoChanges = tempoMapStore.value?.changes ?? [];
            try {
                const context = getAudioContext();
                const playbackDelay =
                    (context.baseLatency || 0) + (context.outputLatency || 0) + getCompensationDelay(slot.trackId);
                const capture = startCapture({ slotId: slot.id, trackId: slot.trackId, inputId: track.inputId });
                observeFirstPass(slot, capture, root, { context, playbackDelay, anchorBeat, tempo, tempoChanges });
            } catch (error) {
                reportCaptureFailure(error);
            }
        }
);

function findArmedAudioTrack(trackId: string) {
    const tracks = getAllTracks().filter((track) => track.id === trackId);
    const track = tracks.at(0);
    return tracks.length === 1 && track?.kind === 'audio' && track.armed ? track : undefined;
}

function observeFirstPass(
    slot: LoopSlot,
    capture: CaptureHandle,
    root: ReturnType<typeof captureProjectRootIdentity>,
    timing: FirstPassTiming
): void {
    let firstFrame: FirstFrame | null = null;
    let finishing = false;
    const owner: LoopSlotCapture = { kind: 'capture', dispose: capture.dispose, finish };
    loopSlotAudio.set(slot.id, owner);
    updateLoopSlot(slot.id, (current) => ({ ...current, state: 'waiting' }));
    void publishFirstFrame();
    void publishTerminal().catch(failCapture);

    function stillOwnsSlot(): boolean {
        return loopSlotAudio.get(slot.id) === owner && captureProjectRootIdentity() === root;
    }

    function failCapture(error: unknown): void {
        if (stillOwnsSlot()) {
            stopSlot(slot.id);
            reportCaptureFailure(error);
        }
    }

    function finish(): void {
        if (finishing) {
            return;
        }
        finishing = true;
        finishCapture(slot.id, capture, failCapture);
    }

    async function publishFirstFrame(): Promise<void> {
        let frame: FirstFrame;
        try {
            frame = await capture.firstFrame;
        } catch (error) {
            logger.debug('Loop Station did not receive its first PCM frame', error);
            return;
        }
        if (!stillOwnsSlot()) {
            return;
        }
        firstFrame = frame;
        if (!finishing) {
            updateLoopSlot(slot.id, (current) => ({ ...current, state: 'recording' }));
        }
    }

    async function publishTerminal(): Promise<void> {
        const result = await capture.terminal;
        if (!stillOwnsSlot()) {
            return;
        }
        if (!finishing || result.kind !== 'completed') {
            const reason =
                result.kind === 'failed' ? result.reason : 'Loop Station input ended before a complete first pass.';
            failCapture(new Error(reason));
            return;
        }
        if (!matchesAdmittedCapture(result, firstFrame, timing.context, slot.trackId)) {
            failCapture(new Error('Loop Station did not receive PCM from its admitted track and clock.'));
            return;
        }
        const buffer = prepareCapturedLoop({
            buffer: result.buffer,
            compensationSeconds: timing.playbackDelay + (result.inputLatencySeconds ?? 0),
            createBuffer: timing.context.createBuffer.bind(timing.context),
        });
        if (!buffer) {
            failCapture(new Error('Loop Station captured no audio after latency compensation.'));
            return;
        }
        try {
            installCapturedLoop(slot.id, buffer, timing);
        } catch (error) {
            failCapture(error);
            return;
        }
        triggerSlot(slot.id);
    }
}

function finishCapture(slotId: string, capture: CaptureHandle, onFailure: (error: unknown) => void): void {
    updateLoopSlot(slotId, (current) => ({ ...current, state: 'finishing' }));
    try {
        capture.stop();
    } catch (error) {
        onFailure(error);
    }
}

function matchesAdmittedCapture(
    result: CompletedCapture,
    firstFrame: FirstFrame | null,
    context: AudioContext,
    trackId: string
): boolean {
    return (
        getAudioContext() === context &&
        context.sampleRate === result.sampleRate &&
        result.buffer.sampleRate === result.sampleRate &&
        Number.isSafeInteger(result.sampleZeroContextFrame) &&
        result.sampleZeroContextFrame >= 0 &&
        (firstFrame === null ||
            (firstFrame.sampleZeroContextFrame === result.sampleZeroContextFrame &&
                firstFrame.sampleRate === result.sampleRate)) &&
        getAllTracks().some((track) => track.id === trackId && track.kind === 'audio')
    );
}

function installCapturedLoop(
    slotId: string,
    buffer: AudioBuffer,
    { tempoChanges, anchorBeat, tempo }: FirstPassTiming
): void {
    const layerId = getNextLayerId();
    const cacheHold = openCachedAudioBufferHold();
    try {
        cacheHold.retain(layerId);
        cacheAudioBuffer({ buffer, bufferId: layerId });
        const lengthBeats = beatAtSecondsFromAnchor(tempoChanges, anchorBeat, buffer.duration, tempo) - anchorBeat;
        loopSlotAudio.set(slotId, { kind: 'loop', bufferId: layerId, cacheHold, playing: null });
        updateLoopSlot(slotId, (current) => ({
            ...current,
            state: 'stopped',
            audioBufferId: layerId,
            lengthBeats,
            layers: [
                {
                    id: layerId,
                    layerIndex: 0,
                    recordedAt: new Date().toISOString(),
                    muted: false,
                    volume: 1,
                },
            ],
        }));
    } catch (error) {
        cacheHold.release();
        throw error;
    }
}

function reportCaptureFailure(error: unknown): void {
    logger.error(new Error('Loop Station first-pass capture failed', { cause: error }));
    notifyUser('The loop could not record a complete pass. Check the audio input and record again.', 'error');
}
