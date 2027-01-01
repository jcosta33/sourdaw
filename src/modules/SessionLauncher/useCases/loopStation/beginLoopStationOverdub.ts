import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { getAllTracks } from '#/modules/Arrangement/useCases';
import {
    cacheAudioBuffer,
    getAudioContext,
    getCachedAudioBuffer,
    getCompensationDelay,
    holdAudioBufferForSession,
    openCachedAudioBufferHold,
    startLoopStationCapture,
} from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { getSettledProjectId } from '#/modules/Project/stores';
import { transportStore } from '#/modules/Transport/stores';
import { scanRecoverableRecordings } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { runAllEffects } from '#/utils/runEffects';

import { getNextLayerId } from '../../repositories/loopStationIdCounter/getNextLayerId';
import { loopStationStore, type LoopLayer, type LoopSlot } from '../../stores/loopStationStore';

import { describeCommittedLoopSlot } from './describeCommittedLoopSlot';
import { formatLoopPartialNotice } from './formatLoopPartialNotice';
import { loopSlotAudio, type LoopSlotPlayback } from './loopSlotAudio';
import { prepareLoopStationOverdub } from './prepareLoopStationOverdub';
import { publishCommittedLoopTake } from './publishCommittedLoopTake';
import { readOverdubFadeFrames } from './readOverdubFadeFrames';
import { stopLoopSlotAudio } from './stopLoopSlotAudio';
import { updateLoopSlot } from './updateLoopSlot';
import { verifyLoopBufferDurable } from './verifyLoopBufferDurable';

type Capture = ReturnType<typeof startLoopStationCapture>;
type FirstFrame = Awaited<Capture['firstFrame']>;
type CaptureTerminal = Awaited<Capture['terminal']>;
type PartialTerminal = Extract<CaptureTerminal, { kind: 'partial' }>;
type AudibleLoop = NonNullable<LoopSlotPlayback['playing']>;
type Preview = ReturnType<AudibleLoop['openOverdubPreview']>;
type Pass = {
    slotId: string;
    trackId: string;
    bufferId: string;
    owner: LoopSlotPlayback;
    token: NonNullable<LoopSlotPlayback['overdub']>;
    playback: AudibleLoop;
    preview: Preview;
    capture: Capture;
    root: ReturnType<typeof captureProjectRootIdentity>;
    context: AudioContext;
    playbackDelay: number;
    snapshot: AudioBuffer;
    feedback: number;
    firstFrame: FirstFrame | null;
    finishing: boolean;
};

type OverdubOwnershipHolds = {
    hold: ReturnType<typeof openCachedAudioBufferHold>;
    snapshotHold: ReturnType<typeof openCachedAudioBufferHold>;
    stagingHold: ReturnType<typeof openCachedAudioBufferHold>;
};

type PreparedOverdubTake = {
    layerId: string;
    committed: NonNullable<ReturnType<typeof describeCommittedLoopSlot>>;
    mixed: AudioBuffer;
};

function buildOverdubRecoveryMetadata(trackName: string | null | undefined, playbackDelay: number) {
    return {
        projectId: getSettledProjectId() ?? null,
        trackName: trackName ?? null,
        startBeat: transportStore.value?.playheadPosition ?? 0,
        latencySeconds: playbackDelay,
    };
}

export const beginLoopStationOverdub = inject({ startCapture: startLoopStationCapture })(
    ({ startCapture }) =>
        function beginLoopStationOverdub(slot: LoopSlot, feedback: number): void {
            const owner = loopSlotAudio.get(slot.id);
            if (owner?.kind !== 'loop' || owner.bufferId !== slot.audioBufferId) {
                return;
            }
            if (owner.overdub) {
                owner.overdub.finish();
                return;
            }
            const playback = owner.playing;
            if (!playback?.isSounding()) {
                return;
            }
            const track = getAllTracks().find((candidate) => candidate.id === slot.trackId);
            if (!track || track.kind !== 'audio' || !track.armed) {
                notifyUser('Arm the loop’s audio track to record an overdub.', 'warning');
                return;
            }

            const root = captureProjectRootIdentity();
            let preview: Preview | undefined;
            try {
                const { context, snapshot, playbackDelay } = snapshotSoundingLoop(slot, owner, playback.sampleRate);
                preview = playback.openOverdubPreview({
                    snapshot,
                    playbackDelay,
                    feedback,
                    fadeFrames: readOverdubFadeFrames(snapshot),
                    onFailure: reportPreviewFailure,
                });
                const capture = startCapture({
                    slotId: slot.id,
                    trackId: slot.trackId,
                    inputId: track.inputId,
                    prepareLivePreview: preview.prepare,
                    recoveryMetadata: buildOverdubRecoveryMetadata(track.name, playbackDelay),
                });
                observeOverdub({
                    slotId: slot.id,
                    trackId: slot.trackId,
                    bufferId: owner.bufferId,
                    owner,
                    playback,
                    capture,
                    root,
                    context,
                    playbackDelay,
                    snapshot,
                    feedback,
                    preview,
                });
            } catch (error) {
                preview?.dispose();
                reportFailure(error);
            }
        }
);

function snapshotSoundingLoop(slot: LoopSlot, owner: LoopSlotPlayback, sampleRate: number) {
    const base = getCachedAudioBuffer({ bufferId: owner.bufferId });
    const context = getAudioContext();
    if (!base || base.sampleRate !== sampleRate || context.sampleRate !== sampleRate) {
        throw new Error('The existing loop does not match its playback clock.');
    }
    const playbackDelay =
        (context.baseLatency || 0) + (context.outputLatency || 0) + getCompensationDelay(slot.trackId);
    const snapshot = context.createBuffer(base.numberOfChannels, base.length, base.sampleRate);
    for (let channel = 0; channel < base.numberOfChannels; channel++) {
        snapshot.getChannelData(channel).set(base.getChannelData(channel));
    }
    return { context, snapshot, playbackDelay };
}

function observeOverdub(entry: Omit<Pass, 'token' | 'finishing' | 'firstFrame'>): void {
    const { capture, owner, slotId, preview } = entry;
    const token = {
        dispose: () => runAllEffects([preview.dispose, capture.dispose]),
        finish: () => finish(pass),
    };
    const pass: Pass = { ...entry, token, firstFrame: null, finishing: false };
    owner.overdub = token;
    // The gesture enters Dub immediately. Only the exact recorder frame can authorize its PCM.
    void capture.firstFrame
        .then(
            (frame) => admit(pass, frame),
            () => undefined
        )
        .catch((error: unknown) => fail(pass, error));
    void capture.terminal.then((result) => publish(pass, result)).catch((error: unknown) => fail(pass, error));
    updateLoopSlot(slotId, (current) => ({ ...current, state: 'overdubbing', overdubHistory: 'pending' }));
}

function currentSlot(pass: Pass): LoopSlot | undefined {
    const { slotId, trackId, bufferId, owner, token, playback, root } = pass;
    if (
        loopSlotAudio.get(slotId) !== owner ||
        owner.overdub !== token ||
        owner.playing !== playback ||
        captureProjectRootIdentity() !== root
    ) {
        return undefined;
    }
    return loopStationStore.value?.slots.find(
        (slot) => slot.id === slotId && slot.trackId === trackId && slot.audioBufferId === bufferId
    );
}

function admit(pass: Pass, frame: FirstFrame): void {
    if (!currentSlot(pass)) {
        return;
    }
    if (
        frame.sampleRate !== pass.playback.sampleRate ||
        !Number.isSafeInteger(frame.sampleZeroContextFrame) ||
        frame.sampleZeroContextFrame < 0
    ) {
        fail(pass, new Error('The overdub input did not start on the loop’s playback clock.'));
        return;
    }
    pass.firstFrame = frame;
}

function finish(pass: Pass): void {
    if (!currentSlot(pass) || pass.finishing) {
        return;
    }
    pass.finishing = true;
    updateLoopSlot(pass.slotId, (slot) => ({ ...slot, state: 'playing' }));
    try {
        const rawFinish = pass.preview.finish();
        if (rawFinish === undefined) {
            pass.capture.stop();
        } else {
            pass.capture.stop(rawFinish);
        }
    } catch (error) {
        fail(pass, error);
    }
}

function requireCompletedPcm(pass: Pass, result: Awaited<Capture['terminal']>) {
    if (!pass.finishing || result.kind !== 'completed') {
        throw new Error(result.kind === 'failed' ? result.reason : 'The overdub input ended before Finish.');
    }
    const { firstFrame, playback, context } = pass;
    if (
        !firstFrame ||
        getAudioContext() !== context ||
        !playback.isSounding() ||
        result.sampleRate !== playback.sampleRate ||
        result.sampleZeroContextFrame !== firstFrame.sampleZeroContextFrame ||
        !getAllTracks().some((track) => track.id === pass.trackId && track.kind === 'audio')
    ) {
        throw new Error('The overdub result did not match its admitted loop and input clock.');
    }
    return result;
}

function buildPreparedOverdubTake({
    pass,
    slot,
    capturedBuffer,
    sampleZeroContextFrame,
    inputLatencySeconds,
}: {
    pass: Pass;
    slot: LoopSlot;
    capturedBuffer: AudioBuffer;
    sampleZeroContextFrame: number;
    inputLatencySeconds: number | null;
}): PreparedOverdubTake {
    const { playback, context, snapshot, playbackDelay } = pass;
    const mixed = prepareLoopStationOverdub({
        snapshot,
        captured: capturedBuffer,
        captureStartFrame: sampleZeroContextFrame,
        playbackStartFrame: playback.startFrame,
        compensationSeconds: playbackDelay + (inputLatencySeconds ?? 0),
        feedback: pass.feedback,
        createBuffer: context.createBuffer.bind(context),
    });
    if (!mixed) {
        throw new Error('The overdub captured no PCM during the loop.');
    }

    const layerId = getNextLayerId();
    const layer: LoopLayer = {
        id: layerId,
        layerIndex: slot.layers.length,
        recordedAt: new Date().toISOString(),
        muted: false,
        volume: 1,
        mixedOverdub: true,
    };
    const committed = describeCommittedLoopSlot({ ...slot, audioBufferId: layerId, layers: [...slot.layers, layer] });
    if (!committed) {
        throw new Error('Loop Station did not prepare a committed overdub.');
    }
    return { layerId, committed, mixed };
}

function prepareOverdubTake(pass: Pass, slot: LoopSlot, terminal: CaptureTerminal): PreparedOverdubTake {
    const result = requireCompletedPcm(pass, terminal);
    return buildPreparedOverdubTake({
        pass,
        slot,
        capturedBuffer: result.buffer,
        sampleZeroContextFrame: result.sampleZeroContextFrame,
        inputLatencySeconds: result.inputLatencySeconds,
    });
}

function adoptCommittedOwner({
    pass,
    slot,
    state,
    prepared,
    holds,
}: {
    pass: Pass;
    slot: LoopSlot;
    state: 'playing' | 'stopped';
    prepared: PreparedOverdubTake;
    holds: OverdubOwnershipHolds;
}): void {
    const { hold, snapshotHold, stagingHold } = holds;
    const { layerId, committed } = prepared;
    snapshotHold.retain(pass.bufferId);
    holdAudioBufferForSession({ buffer: pass.snapshot, bufferId: pass.bufferId });
    const previousHold = pass.owner.cacheHold;
    const oldHistory = pass.owner.history;
    pass.owner.cacheHold = hold;
    pass.owner.bufferId = layerId;
    pass.owner.history = {
        bufferId: pass.bufferId,
        cacheHold: snapshotHold,
        layers: slot.layers,
        direction: 'undo',
        root: pass.root,
    };
    delete pass.owner.overdub;
    updateLoopSlot(slot.id, (current) => ({
        ...current,
        ...committed,
        state,
        overdubHistory: 'undo',
    }));
    previousHold.release();
    oldHistory?.cacheHold.release();
    stagingHold.release();
}

async function commitPreparedOverdub(pass: Pass, slot: LoopSlot, prepared: PreparedOverdubTake): Promise<boolean> {
    const holds: OverdubOwnershipHolds = {
        hold: openCachedAudioBufferHold(),
        snapshotHold: openCachedAudioBufferHold(),
        stagingHold: openCachedAudioBufferHold(),
    };
    const publication = { holdTransferred: false };
    let replacement: ReturnType<typeof pass.playback.prepareBufferReplacement> | undefined;
    const snapshotId = `${prepared.layerId}-before`;
    let replacementCanceled = false;

    function cancelReplacement(): void {
        if (replacementCanceled) {
            return;
        }
        replacementCanceled = true;
        replacement?.cancel();
    }

    function adopt(adoptSlot: LoopSlot, state: 'playing' | 'stopped'): void {
        adoptCommittedOwner({ pass, slot: adoptSlot, state, prepared, holds });
    }

    try {
        holds.stagingHold.retain(snapshotId);
        holdAudioBufferForSession({ buffer: pass.snapshot, bufferId: snapshotId });
        holds.hold.retain(prepared.layerId);
        cacheAudioBuffer({ buffer: prepared.mixed, bufferId: prepared.layerId });
        const preparedReplacement = pass.playback.prepareBufferReplacement(prepared.mixed);
        replacement = preparedReplacement;
        await publishCommittedLoopTake({
            slot: prepared.committed,
            previousBufferId: pass.bufferId,
            isCurrent: () =>
                currentSlot(pass) !== undefined &&
                getAllTracks().some((track) => track.id === pass.trackId && track.kind === 'audio'),
            install: () => {
                try {
                    preparedReplacement.commit();
                } catch (error) {
                    stopLoopSlotAudio(slot.id, false);
                    adopt(slot, 'stopped');
                    publication.holdTransferred = true;
                    try {
                        cancelReplacement();
                    } catch (cancelError) {
                        logger.error(
                            new Error('Loop Station overdub replacement cleanup failed', { cause: cancelError })
                        );
                    }
                    reportHandoffFailure(error);
                    return;
                }
                adopt(slot, 'playing');
                publication.holdTransferred = true;
            },
        });
        if (!publication.holdTransferred && currentSlot(pass)) {
            throw new Error('The prepared overdub did not commit.');
        }
        return publication.holdTransferred;
    } finally {
        if (!publication.holdTransferred) {
            runAllEffects([
                cancelReplacement,
                () => holds.hold.release(),
                () => holds.snapshotHold.release(),
                () => holds.stagingHold.release(),
            ]);
        }
    }
}

function matchesAdmittedOverdubClock(pass: Pass, terminal: PartialTerminal): number | null {
    const { firstFrame, playback, context } = pass;
    if (
        terminal.sampleZeroContextFrame === null ||
        !Number.isSafeInteger(terminal.sampleZeroContextFrame) ||
        terminal.sampleZeroContextFrame < 0 ||
        getAudioContext() !== context ||
        !playback.isSounding() ||
        terminal.sampleRate !== playback.sampleRate ||
        (firstFrame !== null && terminal.sampleZeroContextFrame !== firstFrame.sampleZeroContextFrame) ||
        !getAllTracks().some((track) => track.id === pass.trackId && track.kind === 'audio')
    ) {
        return null;
    }
    return terminal.sampleZeroContextFrame;
}

async function preserveLoopOverdubForRecovery(pass: Pass, terminal: PartialTerminal): Promise<void> {
    await terminal.finalizeTempFile('preserve-for-recovery');
    if (captureProjectRootIdentity() !== pass.root) {
        notifyUser(
            'Loop overdub stopped — the project switched branches while the take was finishing, so it was not kept.',
            'warning'
        );
        return;
    }
    void scanRecoverableRecordings(getSettledProjectId() ?? null, { silent: true });
    notifyUser(
        formatLoopPartialNotice({
            reason: terminal.reason,
            durationSeconds: terminal.buffer.duration,
            mode: 'loop-overdub',
            storageOutcome: 'preserved-temp',
        }),
        'error'
    );
}

async function publishPartialOverdub(pass: Pass, slot: LoopSlot, terminal: PartialTerminal): Promise<void> {
    const sampleZeroContextFrame = matchesAdmittedOverdubClock(pass, terminal);
    if (sampleZeroContextFrame === null) {
        cleanupOverdubPassState(pass);
        await preserveLoopOverdubForRecovery(pass, terminal);
        return;
    }
    try {
        const prepared = buildPreparedOverdubTake({
            pass,
            slot,
            capturedBuffer: terminal.buffer,
            sampleZeroContextFrame,
            inputLatencySeconds: terminal.inputLatencySeconds,
        });
        const committed = await commitPreparedOverdub(pass, slot, prepared);
        if (!committed) {
            await preserveLoopOverdubForRecovery(pass, terminal);
            return;
        }
        const durable = await verifyLoopBufferDurable(prepared.layerId, 'Loop Station partial overdub');
        if (!durable) {
            await preserveLoopOverdubForRecovery(pass, terminal);
            return;
        }
        await terminal.finalizeTempFile('committed');
        notifyUser(
            formatLoopPartialNotice({
                reason: terminal.reason,
                durationSeconds: terminal.buffer.duration,
                mode: 'loop-overdub',
                storageOutcome: 'saved',
            }),
            'warning'
        );
    } catch (error) {
        if (currentSlot(pass)) {
            cleanupOverdubPassState(pass);
        }
        logger.error(new Error('Loop Station partial overdub failed', { cause: error }));
        await preserveLoopOverdubForRecovery(pass, terminal);
    }
}

async function publish(pass: Pass, terminal: CaptureTerminal): Promise<void> {
    const slot = currentSlot(pass);
    if (!slot) {
        if (terminal.kind === 'partial') {
            void terminal.finalizeTempFile('preserve-for-recovery');
        }
        return;
    }
    if (terminal.kind === 'partial') {
        await publishPartialOverdub(pass, slot, terminal);
        return;
    }
    const prepared = prepareOverdubTake(pass, slot, terminal);
    await commitPreparedOverdub(pass, slot, prepared);
}

function cleanupOverdubPassState(pass: Pass): void {
    delete pass.owner.overdub;
    try {
        pass.token.dispose();
    } catch (cleanupError) {
        logger.error(new Error('Loop Station overdub cleanup failed', { cause: cleanupError }));
    }
    updateLoopSlot(pass.slotId, (slot) => ({
        ...slot,
        state: 'playing',
        overdubHistory: pass.owner.history?.direction,
    }));
}

function fail(pass: Pass, error: unknown): void {
    if (!currentSlot(pass)) {
        return;
    }
    cleanupOverdubPassState(pass);
    reportFailure(error);
}

function reportFailure(error: unknown): void {
    logger.error(new Error('Loop Station overdub capture failed', { cause: error }));
    notifyUser('The overdub could not be recorded. The existing loop is still available.', 'error');
}

function reportHandoffFailure(error: unknown): void {
    logger.error(new Error('Loop Station overdub playback handoff failed', { cause: error }));
    notifyUser(
        'The overdub was saved, but the new loop could not start playing. It is stopped and can be replayed or undone.',
        'warning'
    );
}

function reportPreviewFailure(reason: string): void {
    notifyUser(`${reason} The take can still be mixed when you press Finish.`, 'warning');
}
