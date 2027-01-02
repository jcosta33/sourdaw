import { logger } from '#/infra/logger/appLogger';
import { activeRecordingRef } from '#/modules/Arrangement/stores';
import { discardRecording, startRecording } from '#/modules/Arrangement/useCases';
import { readNativeClapAuxReturnRecordingRefusal } from '#/modules/AudioEngine/stores';
import {
    readAudioEngine,
    getAudioContext,
    releasePreparedAudioRecording,
    stopAudioRecording,
    getMixLatencySeconds,
} from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { samplesToBeat, secondsBetweenBeats, type TempoChange } from '../../models/TempoMap';
import { getTransportState } from '../../repositories/transport/getTransportState';
import { updateTransportState } from '../../repositories/transport/updateTransportState';
import { playheadClockRef } from '../../stores/playheadClockRef';
import { playheadPositionRef } from '../../stores/playheadPositionRef';
import { playheadSeekRequestRef } from '../../stores/playheadSeekRequestRef';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../stores/timeSignatureMapStore';
import { DEFAULT_TEMPO_BPM } from '../../stores/transportStore';
import { nativeRecordingEntry } from '../playheadScheduler/nativeRecordingEntry';

import { completeManualRecording, type ManualTransportHold as TransportHold } from './completeManualRecording';
import { createRecordingCaptureClocks } from './createRecordingCaptureClocks';
import { finishManualRecordingStart } from './finishManualRecordingStart';
import { readTakeTargetAudioTracks } from './readTakeTargetAudioTracks';
import { recordingLifecycle } from './recordingLifecycle';
import { refusesWithoutTakeTarget } from './refusesWithoutTakeTarget';
import { resolveRollStartBeat } from './resolveRollStartBeat';
import { startCountInRecording } from './startCountInRecording';
import { startManualTrackCapture } from './startManualTrackCapture';
import { startPlayback } from './startPlayback';
import { stopActiveRecording } from './stopActiveRecording';

import type { startAudioRecording } from '#/modules/AudioEngine/useCases';

function capturePlayingAdmissionClock(
    hold: TransportHold,
    captureClocks: ReturnType<typeof createRecordingCaptureClocks>
): void {
    const read = captureClocks.nativeClock.read(getAudioContext());
    if (read.carrier === 'native') {
        hold.nativeOwned = true;
        if (read.status === 'available' && read.snapshot.forwardAuthorized !== false) {
            const entry = nativeRecordingEntry(read.snapshot);
            hold.rolledAtContextSeconds = entry.contextSeconds;
            hold.captureStartSongSeconds = entry.songSeconds;
            hold.firstPassContextSeconds = entry.contextSeconds;
        }
        return;
    }
    hold.rolledAtContextSeconds = playheadClockRef.audioTimeSeconds;
    hold.captureStartSongSeconds = secondsBetweenBeats(
        tempoMapStore.value?.changes ?? [],
        0,
        playheadClockRef.beat,
        getTransportState()?.tempo ?? DEFAULT_TEMPO_BPM
    );
}

function createCaptureOwner(
    track: ReturnType<typeof readTakeTargetAudioTracks>[number],
    captureClocks: ReturnType<typeof createRecordingCaptureClocks>,
    hold: TransportHold,
    latencySeconds: number
) {
    const clock = captureClocks.create(track.id, latencySeconds);
    if (hold.rolledAtContextSeconds !== null && hold.captureStartSongSeconds !== null) {
        clock.relocation = {
            contextSeconds: hold.rolledAtContextSeconds,
            songSeconds: hold.captureStartSongSeconds,
        };
        if (hold.nativeOwned) {
            clock.relocation.effectiveFromContextSeconds = hold.rolledAtContextSeconds + latencySeconds;
        }
    }
    return { track, totalLatencySec: latencySeconds, captureClock: clock };
}

function createManualCaptureClocks(ctx: AudioContext, hold: TransportHold) {
    return createRecordingCaptureClocks(
        ctx,
        (beat) =>
            secondsBetweenBeats(
                tempoMapStore.value?.changes ?? [],
                0,
                beat,
                getTransportState()?.tempo ?? DEFAULT_TEMPO_BPM
            ),
        () => {
            hold.endedAtContextSeconds ??= ctx.currentTime;
        }
    );
}

function openManualRecordingClips(
    rolling: boolean,
    anchorBeat: number | undefined,
    hold: TransportHold,
    changes: readonly TempoChange[],
    tempo: number
): ReturnType<typeof startRecording> {
    if (!rolling) {
        return startRecording(anchorBeat, () => hold.firstPassContextSeconds);
    }
    // Worker readiness and its first input block can arrive after admission.
    // Preserve the playback correlation that was retained before producer start.
    if (hold.rolledAtContextSeconds === null) {
        // Native admission stays explicitly pending until a dated observation exists.
        if (!hold.nativeOwned) {
            hold.captureStartSongSeconds = secondsBetweenBeats(changes, 0, playheadClockRef.beat, tempo);
            hold.rolledAtContextSeconds = playheadClockRef.audioTimeSeconds;
        }
    }
    if (hold.firstPassContextSeconds !== null && hold.captureStartSongSeconds !== null) {
        return startRecording(playheadPositionRef.current, undefined, {
            beat: samplesToBeat(changes, hold.captureStartSongSeconds, tempo, 1),
            contextSeconds: hold.firstPassContextSeconds,
        });
    }
    if (hold.nativeOwned) {
        return startRecording(playheadPositionRef.current, undefined, null);
    }
    return startRecording(playheadPositionRef.current);
}

function createManualCaptureSession(
    ctx: AudioContext,
    transportHold: TransportHold,
    captureClocks: ReturnType<typeof createManualCaptureClocks>,
    stillOwnsCaptureRoot: () => boolean
) {
    return {
        clips: [] as ReturnType<typeof startRecording>,
        changes: structuredClone(tempoMapStore.value?.changes ?? []),
        tempo: getTransportState()?.tempo ?? DEFAULT_TEMPO_BPM,
        transportHold,
        captureClocks,
        nowContextSeconds: () => ctx.currentTime,
        stillOwnsCaptureRoot,
    };
}

function completeOwnerRecording(
    owner: ReturnType<typeof createCaptureOwner>,
    result: Parameters<Parameters<typeof startAudioRecording>[1]>[0],
    session: ReturnType<typeof createManualCaptureSession>
): void {
    session.captureClocks.remove(owner.track.id);
    completeManualRecording({
        result,
        recClip: session.clips.find((clip) => clip.trackId === owner.track.id),
        totalLatencySec: owner.totalLatencySec,
        transportHold: session.transportHold,
        captureClock: owner.captureClock,
        admissionChanges: session.changes,
        admissionTempo: session.tempo,
        nowContextSeconds: session.nowContextSeconds(),
        stillOwnsCaptureRoot: session.stillOwnsCaptureRoot,
    });
}

async function settleAudioRecordingStarts({
    recordingStarts,
    startToken,
    disposeClocks,
    stillOwnsCaptureRoot,
}: {
    recordingStarts: Array<Promise<boolean>>;
    startToken: number;
    disposeClocks: () => void;
    stillOwnsCaptureRoot: () => boolean;
}): Promise<boolean> {
    if (recordingStarts.length === 0) {
        return true;
    }
    const starts = await Promise.allSettled(recordingStarts);
    for (const start of starts) {
        if (start.status === 'rejected') {
            logger.error(new Error('Audio recording failed to start', { cause: start.reason }));
        }
    }
    if (!recordingLifecycle.ownsPendingRecordingStart(startToken)) {
        disposeClocks();
        return false;
    }
    const failedInput = starts.some((start) => start.status === 'rejected' || !start.value);
    // Hardware admission can resolve after a fork installed a successor.
    if (failedInput || !stillOwnsCaptureRoot()) {
        disposeClocks();
        recordingLifecycle.completePendingRecordingStart(startToken);
        await stopAudioRecording();
        let reason = 'Recording was not started — the project moved to another branch. Try again.';
        if (failedInput) {
            reason = 'Unable to start recording. Check the selected audio input.';
        }
        notifyUser(reason, 'error');
        return false;
    }
    return true;
}

function settleCountInTrackStartInBackground(input: {
    owner: ReturnType<typeof createCaptureOwner>;
    startPromise: Promise<boolean>;
    captureClocks: ReturnType<typeof createManualCaptureClocks>;
    captureSession: ReturnType<typeof createManualCaptureSession>;
    stillOwnsCaptureRoot: () => boolean;
    stopsAtAdmission: number;
}): void {
    const { owner, startPromise, captureClocks, captureSession, stillOwnsCaptureRoot, stopsAtAdmission } = input;
    const discardUnstartedClip = (): void => {
        const clip = captureSession.clips.find((candidate) => candidate.trackId === owner.track.id);
        if (clip && stillOwnsCaptureRoot() && activeRecordingRef.current.includes(clip.id)) {
            discardRecording(clip.id);
            if (activeRecordingRef.current.length === 0) {
                updateTransportState({ isRecording: false });
            }
        }
    };
    const canNotifyFailure = (): boolean =>
        stillOwnsCaptureRoot() && recordingLifecycle.recordingStopCount === stopsAtAdmission;
    void startPromise.then(
        (started) => {
            if (!started) {
                captureClocks.remove(owner.track.id);
                discardUnstartedClip();
                if (canNotifyFailure()) {
                    notifyUser('Unable to start recording on an armed track. Check the selected audio input.', 'error');
                }
            }
            return undefined;
        },
        (error: unknown) => {
            captureClocks.remove(owner.track.id);
            logger.error(new Error('Count-in audio recording failed to start', { cause: error }));
            discardUnstartedClip();
            if (canNotifyFailure()) {
                notifyUser('Unable to start recording on an armed track. Check the selected audio input.', 'error');
            }
        }
    );
}

function launchTrackCaptures(input: {
    captureOwners: ReadonlyArray<ReturnType<typeof createCaptureOwner>>;
    startToken: number;
    anchorBeat: number | undefined;
    ctx: AudioContext;
    captureClocks: ReturnType<typeof createManualCaptureClocks>;
    captureSession: ReturnType<typeof createManualCaptureSession>;
    stillOwnsCaptureRoot: () => boolean;
    countInStartFrame: number | undefined;
    stopsAtAdmission: number;
}): Array<Promise<boolean>> {
    const {
        captureOwners,
        startToken,
        anchorBeat,
        ctx,
        captureClocks,
        captureSession,
        stillOwnsCaptureRoot,
        countInStartFrame,
        stopsAtAdmission,
    } = input;
    const isCountIn = countInStartFrame !== undefined;
    return captureOwners.map((owner) => {
        const captureInput: Parameters<typeof startManualTrackCapture>[0] = {
            owner,
            startToken,
            anchorBeat,
            isBrowserCarrier: () => captureClocks.nativeClock.read(ctx).carrier === 'browser',
            stillOwnsCaptureRoot,
            onTerminal: (result) => completeOwnerRecording(owner, result, captureSession),
        };
        if (isCountIn) {
            captureInput.startFrame = countInStartFrame;
            captureInput.allowLateStart = true;
            captureInput.allowLateObserver = true;
            captureInput.stopsAtAdmission = stopsAtAdmission;
        }
        return startManualTrackCapture(captureInput);
    });
}

function releaseDisarmedPreparedTracks(
    preparedTrackIds: readonly string[] | undefined,
    captureOwners: ReadonlyArray<ReturnType<typeof createCaptureOwner>>
): void {
    if (!preparedTrackIds || preparedTrackIds.length === 0) {
        return;
    }
    const ownerIds = new Set(captureOwners.map((owner) => owner.track.id));
    for (const trackId of preparedTrackIds) {
        if (!ownerIds.has(trackId)) {
            releasePreparedAudioRecording(trackId);
        }
    }
}

async function settleActualRecordingStart(input: {
    captureOwners: ReadonlyArray<ReturnType<typeof createCaptureOwner>>;
    recordingStarts: Array<Promise<boolean>>;
    startToken: number;
    anchorBeat: number | undefined;
    transportHold: TransportHold;
    captureClocks: ReturnType<typeof createManualCaptureClocks>;
    captureSession: ReturnType<typeof createManualCaptureSession>;
    stillOwnsCaptureRoot: () => boolean;
    countInStartFrame: number | undefined;
    stopsAtAdmission: number;
}): Promise<boolean> {
    const {
        captureOwners,
        recordingStarts,
        startToken,
        anchorBeat,
        transportHold,
        captureClocks,
        captureSession,
        stillOwnsCaptureRoot,
        countInStartFrame,
        stopsAtAdmission,
    } = input;
    const finishRecordingStart = (): Promise<boolean> =>
        finishManualRecordingStart({
            startToken,
            detachReaders: captureClocks.dispose,
            owners: captureOwners,
            openClips: (admitted) => {
                captureSession.tempo = admitted.tempo;
                captureSession.changes = admitted.changes;
                captureSession.clips = openManualRecordingClips(
                    admitted.rolling,
                    anchorBeat,
                    transportHold,
                    captureSession.changes,
                    captureSession.tempo
                );
                return captureSession.clips;
            },
        });

    if (countInStartFrame !== undefined) {
        const started = await finishRecordingStart();
        for (let index = 0; index < captureOwners.length; index++) {
            const owner = captureOwners[index];
            const startPromise = recordingStarts[index];
            if (owner && startPromise) {
                settleCountInTrackStartInBackground({
                    owner,
                    startPromise,
                    captureClocks,
                    captureSession,
                    stillOwnsCaptureRoot,
                    stopsAtAdmission,
                });
            }
        }
        return started;
    }

    const started = await settleAudioRecordingStarts({
        recordingStarts,
        startToken,
        disposeClocks: captureClocks.dispose,
        stillOwnsCaptureRoot,
    });
    if (!started) {
        return false;
    }
    if (!recordingLifecycle.ownsPendingRecordingStart(startToken)) {
        captureClocks.dispose();
        await stopAudioRecording();
        return false;
    }
    return finishRecordingStart();
}

async function beginActualRecording(input: {
    startToken: number;
    anchorBeat: number | undefined;
    transportHold: TransportHold;
    countInStartFrame: number | undefined;
    preparedTrackIds: readonly string[] | undefined;
}): Promise<boolean> {
    const { startToken, anchorBeat, transportHold, countInStartFrame, preparedTrackIds } = input;
    const ctx = getAudioContext();
    const captureRootIdentity = captureProjectRootIdentity();
    const stillOwnsCaptureRoot = (): boolean => captureProjectRootIdentity() === captureRootIdentity;
    const totalLatencySeconds = (ctx.baseLatency || 0) + (ctx.outputLatency || 0) + getMixLatencySeconds();
    const audioTracks = readTakeTargetAudioTracks();
    const captureClocks = createManualCaptureClocks(ctx, transportHold);
    if (getTransportState()?.isPlaying) {
        capturePlayingAdmissionClock(transportHold, captureClocks);
    }
    const captureOwners = audioTracks.map((track) =>
        createCaptureOwner(track, captureClocks, transportHold, totalLatencySeconds)
    );
    releaseDisarmedPreparedTracks(preparedTrackIds, captureOwners);
    captureClocks.register();
    const captureSession = createManualCaptureSession(ctx, transportHold, captureClocks, stillOwnsCaptureRoot);
    const stopsAtAdmission = recordingLifecycle.recordingStopCount;
    const recordingStarts = launchTrackCaptures({
        captureOwners,
        startToken,
        anchorBeat,
        ctx,
        captureClocks,
        captureSession,
        stillOwnsCaptureRoot,
        countInStartFrame,
        stopsAtAdmission,
    });

    return settleActualRecordingStart({
        captureOwners,
        recordingStarts,
        startToken,
        anchorBeat,
        transportHold,
        captureClocks,
        captureSession,
        stillOwnsCaptureRoot,
        countInStartFrame,
        stopsAtAdmission,
    });
}

function createPlaybackRollHandler(
    transportHold: TransportHold,
    recordPointBeat: number
): (contextSeconds: number, beat: number) => void {
    return (contextSeconds, beat) => {
        if (transportHold.endedAtContextSeconds !== null) {
            return;
        }
        const rolled = getTransportState();
        const changes = structuredClone(tempoMapStore.value?.changes ?? []);
        const tempo = rolled?.tempo ?? DEFAULT_TEMPO_BPM;
        transportHold.rolledAtContextSeconds = contextSeconds;
        transportHold.rollTempoChanges = changes;
        transportHold.rollDefaultTempo = tempo;
        transportHold.captureStartSongSeconds = secondsBetweenBeats(changes, 0, beat, tempo);
        const loopStart = rolled?.loopStart ?? recordPointBeat;
        const firstPassBeat = Math.max(recordPointBeat, loopStart);
        transportHold.firstPassContextSeconds =
            contextSeconds + secondsBetweenBeats(changes, beat, firstPassBeat, tempo);
    };
}

async function rollPlaybackAfterRecordingStart(
    anchorBeat: number | undefined,
    transportHold: TransportHold,
    stillOwnsStoppedRecording: () => boolean
): Promise<void> {
    const current = getTransportState();
    if (transportHold.endedAtContextSeconds !== null || !current || current.isPlaying) {
        return;
    }
    const ctx = getAudioContext();
    // The instant the transport is asked to roll, read on the clock the
    // capture runs on: the take opened here is placed against it.
    transportHold.requestedAtContextSeconds = ctx.currentTime;
    const recordPointBeat = current.playheadPosition;
    const rollStartBeat = resolveRollStartBeat(current, timeSignatureMapStore.value?.changes ?? []);
    transportHold.rollLeadBeats = recordPointBeat - rollStartBeat;
    const rollOptions = anchorBeat !== undefined ? ({ countIn: true } as const) : undefined;
    await startPlayback(createPlaybackRollHandler(transportHold, recordPointBeat), rollOptions);
    if (transportHold.rolledAtContextSeconds === null && stillOwnsStoppedRecording()) {
        await stopActiveRecording(stillOwnsStoppedRecording);
    }
}

function beginRecordingAndMaybePlayback(
    anchorBeat?: number,
    countInStartFrame?: number,
    preparedTrackIds?: readonly string[]
): void {
    const startToken = recordingLifecycle.beginPendingRecordingStart();
    const requestRoot = captureProjectRootIdentity();
    const stillOwnsStoppedRecording = (): boolean => {
        const current = getTransportState();
        return (
            recordingLifecycle.isLatestRecordingStart(startToken) &&
            captureProjectRootIdentity() === requestRoot &&
            current?.isRecording === true &&
            current.isPlaying === false
        );
    };
    const transportHold: TransportHold = {
        nativeOwned: false,
        isCountIn: anchorBeat !== undefined,
        requestedAtContextSeconds: null,
        rolledAtContextSeconds: null,
        rollLeadBeats: null,
        rollTempoChanges: null,
        rollDefaultTempo: null,
        captureStartSongSeconds: null,
        firstPassContextSeconds: null,
        endedAtContextSeconds: null,
    };
    void beginActualRecording({ startToken, anchorBeat, transportHold, countInStartFrame, preparedTrackIds })
        .then(async (started) => {
            if (started) {
                await rollPlaybackAfterRecordingStart(anchorBeat, transportHold, stillOwnsStoppedRecording);
            }
            return null;
        })
        .catch((error: unknown) => {
            logger.error(new Error('Recording admission or cleanup failed', { cause: error }));
            notifyUser('Recording could not be completed. Check the take before trying again.', 'error');
        });
}

function refusesWhileDisconnectingClapReturn(): boolean {
    const reason = readNativeClapAuxReturnRecordingRefusal();
    if (!reason) {
        return false;
    }
    notifyUser(reason, 'warning');
    return true;
}

export function toggleRecording(): void {
    const preview = readAudioEngine().beginAudioPreviewIntent();
    preview.release();
    playheadSeekRequestRef.current++;
    const state = getTransportState();
    if (!state) {
        return;
    }

    if (recordingLifecycle.hasPendingRecordingStart() || state.isRecording) {
        void stopActiveRecording();
        return;
    }

    if (refusesWhileDisconnectingClapReturn()) {
        return;
    }

    if (state.punchInEnabled && state.punchOutBeat > state.punchInBeat) {
        // Punch arming, not recording. The scheduler owns the record window
        // (`startPlayheadScheduler`: punch-in at `punchInBeat`, punch-out at
        // `punchOutBeat`), and its punch-in branch is gated on
        // `!current.isRecording`. Opening the recording here therefore both
        // anchored the capture at the playhead instead of `punchInBeat` and
        // left `punchRecordingActive` false, which is the flag the punch-out
        // branch reads — so it also never punched out. Rolling the transport
        // and standing back is what makes the region govern both ends.
        //
        // A degenerate region (`punchOutBeat <= punchInBeat`) is excluded: the
        // scheduler refuses to punch on it, so diverting would leave Record
        // with no path to a recording at all.
        if (!state.isPlaying) {
            void startPlayback();
        }
        return;
    }

    // Record needs a take target. `startRecording` opens take clips on armed,
    // recording-eligible tracks; with none armed it creates nothing, yet the
    // transport below would present an engaged recording and roll playback
    // under its name — a record button that captures nothing and says so only
    // in its tooltip. Refuse with the arm guidance instead (#3679). The same
    // admission governs the count-in branch below: counting in for a take
    // that cannot exist is the same defect one count earlier. The punch arm
    // above stays open — it engages no recording, and the scheduler owns the
    // window it arms.
    if (refusesWithoutTakeTarget()) {
        return;
    }

    if (state.countInEnabled && state.countInBars > 0) {
        startCountInRecording(state, preview.ready, beginRecordingAndMaybePlayback);
        return;
    }

    beginRecordingAndMaybePlayback();
}
