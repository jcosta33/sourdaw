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
import { getSettledProjectId } from '#/modules/Project/stores';
import {
    captureGestureClock,
    DEFAULT_TEMPO_BPM,
    tempoMapStore,
    timeSignatureMapStore,
    transportStore,
} from '#/modules/Transport/stores';
import {
    beatAtSecondsFromAnchor,
    createMusicalPositionProjector,
    scanRecoverableRecordings,
    secondsBetweenBeats,
} from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getNextLayerId } from '../../repositories/loopStationIdCounter/getNextLayerId';
import { loopStationStore } from '../../stores/loopStationStore';

import { createLoopRecordClock } from './createLoopRecordClock';
import { describeCommittedLoopSlot } from './describeCommittedLoopSlot';
import { formatLoopPartialNotice } from './formatLoopPartialNotice';
import { loopSlotAudio, type LoopSlotCapture } from './loopSlotAudio';
import { prepareCapturedLoop } from './prepareCapturedLoop';
import { publishCommittedLoopTake } from './publishCommittedLoopTake';
import { resolveCapturedLoopTailFrames } from './resolveCapturedLoopTailFrames';
import { resolveFreePassRecordedBeatsPerBar } from './resolveFreePassRecordedBeatsPerBar';
import { stopSlot } from './stopSlot';
import { triggerSlot } from './triggerSlot';
import { updateLoopSlot } from './updateLoopSlot';
import { verifyLoopBufferDurable } from './verifyLoopBufferDurable';

import type { LoopSlot } from '../../stores/loopStationStore';

type CaptureHandle = ReturnType<typeof startLoopStationCapture>;
type FirstFrame = Awaited<CaptureHandle['firstFrame']>;
type CaptureTerminal = Awaited<CaptureHandle['terminal']>;
type CompletedCapture = Extract<CaptureTerminal, { kind: 'completed' }>;
type PartialCapture = Extract<CaptureTerminal, { kind: 'partial' }>;
type RecordClock = ReturnType<typeof createLoopRecordClock>;
type Boundary = ReturnType<RecordClock['nextBoundary']>;
type QuantizedPass = { clock: RecordClock; start: Boundary };
type CaptureEnd = { frame: number; lengthBeats: number; recordedBeatsPerBar: number | null };
type CaptureStop = { loopFrames: number; captureEndFrame: number };
type FixedEnd =
    | { kind: 'absolute'; end: CaptureEnd }
    | { kind: 'relative'; frames: number; lengthBeats: number; recordedBeatsPerBar: number | null };
type RecordPlan = { quantized: QuantizedPass | null; fixed: FixedEnd | null };
type FirstPassTiming = {
    context: AudioContext;
    playbackDelay: number;
    anchorBeat: number;
    tempo: number;
    tempoChanges: Parameters<typeof beatAtSecondsFromAnchor>[0];
    defaultNumerator: number;
    defaultDenominator: number;
    timeSignatureChanges: Parameters<typeof resolveFreePassRecordedBeatsPerBar>[0]['timing']['timeSignatureChanges'];
    isPlaying: boolean;
    isLooping: boolean;
    loopStart: number;
    loopEnd: number;
} & RecordPlan;

const DEFAULT_TRANSPORT_SNAPSHOT = {
    playheadPosition: 0,
    tempo: DEFAULT_TEMPO_BPM,
    timeSignatureNumerator: 4,
    timeSignatureDenominator: 4,
    isPlaying: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 0,
};

function normalizeRecoveryTrackName(trackName: string | null | undefined): string | null {
    return trackName ?? null;
}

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
                    recoveryMetadata: {
                        projectId: getSettledProjectId() ?? null,
                        trackName: normalizeRecoveryTrackName(track.name),
                        startBeat: timing.anchorBeat,
                        latencySeconds: timing.playbackDelay,
                    },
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
    const context = getAudioContext();
    const plan = readRecordPlan(slot, context, root);
    const snapshot = readTransportSnapshot(transport);
    const anchorBeat = resolveFirstPassAnchorBeat(snapshot, plan);
    const playbackDelay =
        (context.baseLatency || 0) + (context.outputLatency || 0) + getCompensationDelay(slot.trackId);
    return {
        context,
        playbackDelay,
        anchorBeat,
        ...snapshot,
        ...plan,
    };
}

function readTransportSnapshot(transport: typeof transportStore.value) {
    const base = transport ?? DEFAULT_TRANSPORT_SNAPSHOT;
    return {
        playheadPosition: base.playheadPosition,
        tempo: base.tempo,
        defaultNumerator: base.timeSignatureNumerator,
        defaultDenominator: base.timeSignatureDenominator,
        tempoChanges: tempoMapStore.value?.changes ?? [],
        timeSignatureChanges: timeSignatureMapStore.value?.changes ?? [],
        isPlaying: base.isPlaying,
        isLooping: base.isLooping,
        loopStart: base.loopStart,
        loopEnd: base.loopEnd,
    };
}

function resolveFirstPassAnchorBeat(
    snapshot: { isPlaying: boolean; playheadPosition: number },
    plan: RecordPlan
): number {
    if (snapshot.isPlaying && plan.quantized === null && plan.fixed === null) {
        return captureGestureClock().beat;
    }
    return snapshot.playheadPosition;
}

function readRecordPlan(
    slot: LoopSlot,
    context: AudioContext,
    root: ReturnType<typeof captureProjectRootIdentity>
): RecordPlan {
    const station = loopStationStore.value;
    const bars = station?.fixedLoopLengthBars ?? 0;
    if (
        transportStore.value?.isPlaying &&
        station?.syncToTransport &&
        station.recordQuantization !== 'off' &&
        slot.quantize
    ) {
        return planQuantizedPass(createLoopRecordClock(context, root), bars);
    }
    return { quantized: null, fixed: bars > 0 ? planImmediateFixedPass(context.sampleRate, bars) : null };
}

function planQuantizedPass(clock: RecordClock, bars: number): RecordPlan {
    if (bars === 0) {
        return { quantized: { clock, start: clock.nextBoundary() }, fixed: null };
    }
    const { start, end } = clock.fixedBoundaries(bars);
    return {
        quantized: { clock, start },
        fixed: {
            kind: 'absolute',
            end: {
                frame: end.frame,
                lengthBeats: clock.lengthBeats(start, end),
                recordedBeatsPerBar: clock.recordedBeatsPerBar(start, end),
            },
        },
    };
}

function planImmediateFixedPass(sampleRate: number, bars: number): FixedEnd {
    const { beat } = captureGestureClock();
    const { bpm, timeSigNum, timeSigDen } = createMusicalPositionProjector()(beat);
    // A free pass measures full bars in the tempo and meter in force at Record.
    const beatsPerBar = timeSigNum * (4 / timeSigDen);
    const lengthBeats = bars * beatsPerBar;
    const frames = Math.round(secondsBetweenBeats([], 0, lengthBeats, bpm) * sampleRate);
    if (!Number.isSafeInteger(frames) || frames <= 0) {
        throw new Error('The selected loop length is outside the capture clock.');
    }
    return {
        kind: 'relative',
        frames,
        lengthBeats,
        recordedBeatsPerBar: Number.isFinite(beatsPerBar) && beatsPerBar > 0 ? beatsPerBar : null,
    };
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
    end: CaptureEnd | undefined;
    captureStop: CaptureStop | undefined;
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
        captureStop: undefined,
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

function resolveCaptureStop(pass: FirstPass, musicalEndFrame: number): CaptureStop | undefined {
    if (pass.firstFrame === null) {
        return undefined;
    }
    const { sampleZeroContextFrame, sampleRate, inputLatencySeconds } = pass.firstFrame;
    const loopFrames = musicalEndFrame - sampleZeroContextFrame;
    if (!Number.isSafeInteger(loopFrames) || loopFrames <= 0) {
        return undefined;
    }
    const compensationSeconds = pass.timing.playbackDelay + (inputLatencySeconds ?? 0);
    const tailFrames = resolveCapturedLoopTailFrames({ loopFrames, compensationSeconds, sampleRate });
    if (tailFrames === null || !Number.isSafeInteger(musicalEndFrame + tailFrames)) {
        throw new Error('The selected loop length is outside the capture clock.');
    }
    return { loopFrames, captureEndFrame: musicalEndFrame + tailFrames };
}

function finishFirstPass(pass: FirstPass): void {
    const { fixed, quantized } = pass.timing;
    if (fixed || !ownsCurrentPass(pass) || pass.finishing || (quantized && pass.firstFrame === null)) {
        return;
    }
    try {
        if (quantized) {
            const end = nextManualEnd(quantized);
            requestFinish(pass, end, resolveCaptureStop(pass, end.frame));
            return;
        }
        let captureStop: CaptureStop | undefined;
        if (pass.firstFrame !== null) {
            const currentFrame = Math.round(pass.timing.context.currentTime * pass.firstFrame.sampleRate);
            captureStop = resolveCaptureStop(pass, currentFrame);
        }
        requestFinish(pass, undefined, captureStop);
    } catch (error) {
        failCapture(pass, error);
    }
}

function nextManualEnd({ clock, start }: QuantizedPass): CaptureEnd {
    const end = clock.nextBoundary(start);
    return {
        frame: end.frame,
        lengthBeats: clock.lengthBeats(start, end),
        recordedBeatsPerBar: clock.recordedBeatsPerBar(start, end),
    };
}

function requestFinish(pass: FirstPass, end: CaptureEnd | undefined, captureStop: CaptureStop | undefined): void {
    pass.end = end;
    pass.captureStop = captureStop;
    pass.finishing = true;
    updateLoopSlot(pass.slotId, (current) => ({ ...current, state: end ? 'queuedFinish' : 'finishing' }));
    if (captureStop) {
        pass.capture.stop(captureStop.captureEndFrame);
        return;
    }
    pass.capture.stop();
}

function resolveFixedEnd(fixed: FixedEnd, sampleZeroContextFrame: number): CaptureEnd {
    if (fixed.kind === 'absolute') {
        return fixed.end;
    }
    return {
        frame: sampleZeroContextFrame + fixed.frames,
        lengthBeats: fixed.lengthBeats,
        recordedBeatsPerBar: fixed.recordedBeatsPerBar,
    };
}

function finishAtFixedEnd(pass: FirstPass, fixed: FixedEnd, firstFrame: FirstFrame): void {
    const { sampleRate, sampleZeroContextFrame } = firstFrame;
    const end = resolveFixedEnd(fixed, sampleZeroContextFrame);
    if (
        sampleRate !== pass.timing.context.sampleRate ||
        !Number.isSafeInteger(sampleZeroContextFrame) ||
        sampleZeroContextFrame < 0 ||
        !Number.isSafeInteger(end.frame) ||
        end.frame <= sampleZeroContextFrame
    ) {
        throw new Error('The fixed Finish does not follow the admitted first PCM frame.');
    }
    requestFinish(pass, end, resolveCaptureStop(pass, end.frame));
}

async function publishFirstFrame(pass: FirstPass): Promise<void> {
    const {
        capture,
        slotId,
        timing: { fixed, quantized },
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
    if (fixed) {
        finishAtFixedEnd(pass, fixed, frame);
        return;
    }
    if (!pass.finishing) {
        updateLoopSlot(slotId, (current) => ({ ...current, state: 'recording' }));
    }
}

async function preserveLoopFirstPassForRecovery(
    pass: FirstPass,
    terminal: PartialCapture,
    messageMode: 'preserved-temp' | 'branch-switch' = 'preserved-temp'
): Promise<void> {
    await terminal.finalizeTempFile('preserve-for-recovery');
    if (messageMode === 'branch-switch' || captureProjectRootIdentity() !== pass.root) {
        notifyUser(
            'Loop recording stopped — the project switched branches while the take was finishing, ' +
                'so it was not kept.',
            'warning'
        );
        return;
    }
    void scanRecoverableRecordings(getSettledProjectId() ?? null, { silent: true });
    notifyUser(
        formatLoopPartialNotice({
            reason: terminal.reason,
            durationSeconds: terminal.buffer.duration,
            mode: 'loop-first-pass',
            storageOutcome: 'preserved-temp',
        }),
        'error'
    );
}

async function publishPartialFirstPass(pass: FirstPass, terminal: PartialCapture): Promise<void> {
    const { timing, firstFrame, trackId, slotId } = pass;
    if (
        terminal.sampleZeroContextFrame === null ||
        !matchesAdmittedCapture(
            { ...terminal, sampleZeroContextFrame: terminal.sampleZeroContextFrame },
            firstFrame,
            timing.context,
            trackId
        )
    ) {
        stopSlot(slotId);
        await preserveLoopFirstPassForRecovery(pass, terminal);
        return;
    }
    const buffer = prepareCapturedLoop({
        buffer: terminal.buffer,
        compensationSeconds: timing.playbackDelay + (terminal.inputLatencySeconds ?? 0),
        createBuffer: timing.context.createBuffer.bind(timing.context),
    });
    if (!buffer) {
        await terminal.finalizeTempFile('committed');
        throw new Error('Loop Station captured no audio after latency compensation.');
    }
    pass.unsubscribeClock?.();
    try {
        const layerId = await installCapturedLoop(pass, buffer, null);
        if (layerId === null) {
            await preserveLoopFirstPassForRecovery(
                pass,
                terminal,
                captureProjectRootIdentity() === pass.root ? 'preserved-temp' : 'branch-switch'
            );
            return;
        }
        const durable = await verifyLoopBufferDurable(layerId, 'Loop Station partial first-pass');
        if (!durable) {
            await preserveLoopFirstPassForRecovery(pass, terminal);
            return;
        }
        await terminal.finalizeTempFile('committed');
        notifyUser(
            formatLoopPartialNotice({
                reason: terminal.reason,
                durationSeconds: buffer.duration,
                mode: 'loop-first-pass',
                storageOutcome: 'saved',
            }),
            'warning'
        );
    } catch (error) {
        stopSlot(slotId);
        logger.error(new Error('Loop Station partial first-pass install failed', { cause: error }));
        await preserveLoopFirstPassForRecovery(pass, terminal);
    }
}

async function publishTerminal(pass: FirstPass): Promise<void> {
    const { capture, timing } = pass;
    const terminal = await capture.terminal;
    if (!ownsCurrentPass(pass)) {
        if (terminal.kind === 'partial') {
            void terminal.finalizeTempFile('preserve-for-recovery');
        }
        return;
    }
    if (terminal.kind === 'partial') {
        await publishPartialFirstPass(pass, terminal);
        return;
    }
    const result = validateTerminalCapture(pass, terminal);
    const { end } = pass;
    const buffer = prepareCapturedLoop({
        buffer: result.buffer,
        compensationSeconds: timing.playbackDelay + (result.inputLatencySeconds ?? 0),
        createBuffer: timing.context.createBuffer.bind(timing.context),
        loopFrames: pass.captureStop?.loopFrames,
    });
    if (!buffer) {
        throw new Error('Loop Station captured no audio after latency compensation.');
    }
    pass.unsubscribeClock?.();
    await installCapturedLoop(pass, buffer, end ?? null);
}

function validateTerminalCapture(pass: FirstPass, result: CaptureTerminal): CompletedCapture {
    if (!pass.finishing || result.kind !== 'completed') {
        const reason =
            result.kind === 'failed' ? result.reason : 'Loop Station input ended before a complete first pass.';
        throw new Error(reason);
    }
    const { trackId, firstFrame, timing, captureStop } = pass;
    if (!matchesAdmittedCapture(result, firstFrame, timing.context, trackId)) {
        throw new Error('Loop Station did not receive PCM from its admitted track and clock.');
    }
    if (captureStop) {
        const expectedCaptureFrames = captureStop.captureEndFrame - result.sampleZeroContextFrame;
        const requiredFrames =
            captureStop.loopFrames +
            Math.round((timing.playbackDelay + (result.inputLatencySeconds ?? 0)) * result.sampleRate);
        if (result.buffer.length !== expectedCaptureFrames || result.buffer.length < requiredFrames) {
            throw new Error('The captured PCM did not cover the selected bars.');
        }
    }
    return result;
}

function matchesAdmittedCapture(
    result: Pick<CompletedCapture, 'sampleRate' | 'buffer' | 'sampleZeroContextFrame'>,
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

async function installCapturedLoop(
    pass: FirstPass,
    buffer: AudioBuffer,
    selectedEnd: CaptureEnd | null
): Promise<string | null> {
    const { slotId, timing } = pass;
    const { tempoChanges, anchorBeat, tempo } = timing;
    const slot = loopStationStore.value?.slots.find((candidate) => candidate.id === slotId);
    if (!slot) {
        return null;
    }
    const layerId = getNextLayerId();
    const lengthBeats =
        selectedEnd?.lengthBeats ??
        beatAtSecondsFromAnchor(tempoChanges, anchorBeat, buffer.duration, tempo) - anchorBeat;
    const recordedBeatsPerBar = resolveFreePassRecordedBeatsPerBar({ selectedEnd, timing, lengthBeats });
    const committed = describeCommittedLoopSlot({
        ...slot,
        audioBufferId: layerId,
        lengthBeats,
        recordedBeatsPerBar,
        layers: [{ id: layerId, layerIndex: 0, recordedAt: new Date().toISOString() }],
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
                    state: selectedEnd === null ? 'stopped' : 'ready',
                }));
                if (selectedEnd !== null) {
                    triggerSlot(slotId, { anchorFrame: selectedEnd.frame });
                } else {
                    triggerSlot(slotId);
                }
            },
        });
        if (!publication.holdTransferred && ownsCurrentPass(pass)) {
            throw new Error('The captured loop did not commit.');
        }
        return publication.holdTransferred ? layerId : null;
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
