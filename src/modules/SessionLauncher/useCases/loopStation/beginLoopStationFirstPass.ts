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
import { loopStationStore } from '../../stores/loopStationStore';

import { createLoopRecordClock } from './createLoopRecordClock';
import { describeCommittedLoopSlot } from './describeCommittedLoopSlot';
import { loopSlotAudio, type LoopSlotCapture } from './loopSlotAudio';
import { prepareCapturedLoop } from './prepareCapturedLoop';
import { publishCommittedLoopTake } from './publishCommittedLoopTake';
import { stopSlot } from './stopSlot';
import { triggerSlot } from './triggerSlot';
import { updateLoopSlot } from './updateLoopSlot';

import type { LoopSlot } from '../../stores/loopStationStore';

type CaptureHandle = ReturnType<typeof startLoopStationCapture>;
type FirstFrame = Awaited<CaptureHandle['firstFrame']>;
type CaptureTerminal = Awaited<CaptureHandle['terminal']>;
type CompletedCapture = Extract<CaptureTerminal, { kind: 'completed' }>;
type RecordClock = ReturnType<typeof createLoopRecordClock>;
type Boundary = ReturnType<RecordClock['nextBoundary']>;
type QuantizedPass = { clock: RecordClock; start: Boundary };
type FirstPassTiming = {
    context: AudioContext;
    playbackDelay: number;
    anchorBeat: number;
    tempo: number;
    tempoChanges: Parameters<typeof beatAtSecondsFromAnchor>[0];
    quantized: QuantizedPass | null;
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
            try {
                const timing = readFirstPassTiming(slot, root);
                const { quantized } = timing;
                const input: Parameters<typeof startCapture>[0] = {
                    slotId: slot.id,
                    trackId: slot.trackId,
                    inputId: track.inputId,
                };
                if (quantized) {
                    input.startFrame = quantized.start.frame;
                }
                const capture = startCapture(input);
                observeFirstPass(slot, capture, root, timing);
            } catch (error) {
                reportCaptureFailure(error);
            }
        }
);

function readFirstPassTiming(slot: LoopSlot, root: ReturnType<typeof captureProjectRootIdentity>): FirstPassTiming {
    const transport = transportStore.value;
    const anchorBeat = transport?.playheadPosition ?? 0;
    const tempo = transport?.tempo ?? DEFAULT_TEMPO_BPM;
    const tempoChanges = tempoMapStore.value?.changes ?? [];
    const context = getAudioContext();
    const playbackDelay =
        (context.baseLatency || 0) + (context.outputLatency || 0) + getCompensationDelay(slot.trackId);
    const quantized = transport?.isPlaying ? planQuantizedPass(slot, context, root) : null;
    return { context, playbackDelay, anchorBeat, tempo, tempoChanges, quantized };
}

function planQuantizedPass(
    slot: LoopSlot,
    context: AudioContext,
    root: ReturnType<typeof captureProjectRootIdentity>
): QuantizedPass | null {
    const station = loopStationStore.value;
    if (!station?.syncToTransport || station.recordQuantization === 'off' || !slot.quantize) {
        return null;
    }
    const clock = createLoopRecordClock(context, root);
    return { clock, start: clock.nextBoundary() };
}

function findArmedAudioTrack(trackId: string) {
    const tracks = getAllTracks().filter((track) => track.id === trackId);
    const track = tracks.at(0);
    return tracks.length === 1 && track?.kind === 'audio' && track.armed ? track : undefined;
}

type FirstPass = {
    slotId: string;
    trackId: string;
    root: ReturnType<typeof captureProjectRootIdentity>;
    capture: CaptureHandle;
    owner: LoopSlotCapture;
    timing: FirstPassTiming;
    firstFrame: FirstFrame | null;
    end: Boundary | undefined;
    finishing: boolean;
    unsubscribeClock: (() => void) | undefined;
};

function observeFirstPass(
    slot: LoopSlot,
    capture: CaptureHandle,
    root: ReturnType<typeof captureProjectRootIdentity>,
    timing: FirstPassTiming
): void {
    const owner: LoopSlotCapture = {
        kind: 'capture',
        dispose: () => {
            pass.unsubscribeClock?.();
            capture.dispose();
        },
        finish: () => finishFirstPass(pass),
    };
    const pass: FirstPass = {
        slotId: slot.id,
        trackId: slot.trackId,
        root,
        capture,
        owner,
        timing,
        firstFrame: null,
        end: undefined,
        finishing: false,
        unsubscribeClock: undefined,
    };
    loopSlotAudio.set(slot.id, owner);
    const { quantized } = timing;
    updateLoopSlot(slot.id, (current) => ({ ...current, state: quantized ? 'queuedRecord' : 'waiting' }));
    void publishFirstFrame(pass).catch((error: unknown) => failCapture(pass, error));
    void publishTerminal(pass).catch((error: unknown) => failCapture(pass, error));
    pass.unsubscribeClock = quantized?.clock.subscribe(() => ownsCurrentPass(pass));
    ownsCurrentPass(pass);
}

function ownsCurrentPass({ slotId, owner, root, timing }: FirstPass): boolean {
    if (loopSlotAudio.get(slotId) !== owner || captureProjectRootIdentity() !== root) {
        return false;
    }
    const { quantized } = timing;
    if (quantized && !quantized.clock.isCurrent(quantized.start)) {
        stopSlot(slotId);
        return false;
    }
    return true;
}

function failCapture(pass: FirstPass, error: unknown): void {
    if (ownsCurrentPass(pass)) {
        stopSlot(pass.slotId);
        reportCaptureFailure(error);
    }
}

function finishFirstPass(pass: FirstPass): void {
    const {
        slotId,
        capture,
        timing: { quantized },
    } = pass;
    if (!ownsCurrentPass(pass) || pass.finishing || (quantized && pass.firstFrame === null)) {
        return;
    }
    try {
        const end = quantized?.clock.nextBoundary(quantized.start);
        pass.end = end;
        pass.finishing = true;
        updateLoopSlot(slotId, (current) => ({ ...current, state: end ? 'queuedFinish' : 'finishing' }));
        if (end) {
            capture.stop(end.frame);
        } else {
            capture.stop();
        }
    } catch (error) {
        failCapture(pass, error);
    }
}

async function publishFirstFrame(pass: FirstPass): Promise<void> {
    const {
        capture,
        slotId,
        timing: { quantized },
    } = pass;
    let frame: FirstFrame;
    try {
        frame = await capture.firstFrame;
    } catch (error) {
        logger.debug('Loop Station did not receive its first PCM frame', error);
        return;
    }
    if (!ownsCurrentPass(pass)) {
        return;
    }
    if (quantized && frame.sampleZeroContextFrame !== quantized.start.frame) {
        throw new Error('The first PCM frame missed the selected Record boundary.');
    }
    pass.firstFrame = frame;
    if (!pass.finishing) {
        updateLoopSlot(slotId, (current) => ({ ...current, state: 'recording' }));
    }
}

async function publishTerminal(pass: FirstPass): Promise<void> {
    const { capture, timing } = pass;
    const terminal = await capture.terminal;
    if (!ownsCurrentPass(pass)) {
        return;
    }
    const result = validateTerminalCapture(pass, terminal);
    const { end } = pass;
    const { quantized } = timing;
    const buffer = prepareCapturedLoop({
        buffer: result.buffer,
        compensationSeconds: timing.playbackDelay + (result.inputLatencySeconds ?? 0),
        createBuffer: timing.context.createBuffer.bind(timing.context),
    });
    if (!buffer) {
        throw new Error('Loop Station captured no audio after latency compensation.');
    }
    const selectedBeats = quantized && end ? quantized.clock.lengthBeats(quantized.start, end) : null;
    pass.unsubscribeClock?.();
    await installCapturedLoop(pass, buffer, selectedBeats);
}

function validateTerminalCapture(pass: FirstPass, result: CaptureTerminal): CompletedCapture {
    if (!pass.finishing || result.kind !== 'completed') {
        const reason =
            result.kind === 'failed' ? result.reason : 'Loop Station input ended before a complete first pass.';
        throw new Error(reason);
    }
    const { trackId, firstFrame, timing, end } = pass;
    if (!matchesAdmittedCapture(result, firstFrame, timing.context, trackId)) {
        throw new Error('Loop Station did not receive PCM from its admitted track and clock.');
    }
    const { quantized } = timing;
    if (quantized && (end === undefined || result.buffer.length !== end.frame - quantized.start.frame)) {
        throw new Error('The captured PCM did not cover the selected bars.');
    }
    return result;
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

async function installCapturedLoop(pass: FirstPass, buffer: AudioBuffer, selectedBeats: number | null): Promise<void> {
    const {
        slotId,
        timing: { tempoChanges, anchorBeat, tempo, quantized },
    } = pass;
    const slot = loopStationStore.value?.slots.find((candidate) => candidate.id === slotId);
    if (!slot) {
        return;
    }
    const layerId = getNextLayerId();
    const lengthBeats =
        selectedBeats ?? beatAtSecondsFromAnchor(tempoChanges, anchorBeat, buffer.duration, tempo) - anchorBeat;
    const committed = describeCommittedLoopSlot({
        ...slot,
        audioBufferId: layerId,
        lengthBeats,
        layers: [{ id: layerId, layerIndex: 0, recordedAt: new Date().toISOString(), muted: false, volume: 1 }],
    });
    if (!committed) {
        throw new Error('Loop Station did not prepare a committed slot.');
    }
    const cacheHold = openCachedAudioBufferHold();
    const publication = { holdTransferred: false };
    try {
        cacheHold.retain(layerId);
        cacheAudioBuffer({ buffer, bufferId: layerId });
        await publishCommittedLoopTake({
            slot: committed,
            isCurrent: () =>
                ownsCurrentPass(pass) &&
                getAllTracks().some((track) => track.id === pass.trackId && track.kind === 'audio'),
            install: () => {
                publication.holdTransferred = true;
                loopSlotAudio.set(slotId, { kind: 'loop', bufferId: layerId, cacheHold, playing: null });
                updateLoopSlot(slotId, (current) => ({
                    ...current,
                    ...committed,
                    state: selectedBeats === null ? 'stopped' : 'ready',
                }));
                if (!quantized) {
                    triggerSlot(slotId);
                }
            },
        });
        if (!publication.holdTransferred && ownsCurrentPass(pass)) {
            throw new Error('The captured loop did not commit.');
        }
    } finally {
        if (!publication.holdTransferred) {
            cacheHold.release();
        }
    }
}

function reportCaptureFailure(error: unknown): void {
    logger.error(new Error('Loop Station first-pass capture failed', { cause: error }));
    notifyUser('The loop could not record a complete pass. Check the audio input and record again.', 'error');
}
