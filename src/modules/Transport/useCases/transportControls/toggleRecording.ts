import { logger } from '#/infra/logger/appLogger';
import { startRecording } from '#/modules/Arrangement/useCases';
import { readNativeClapAuxReturnRecordingRefusal } from '#/modules/AudioEngine/stores';
import {
    readAudioEngine,
    resumeEngine,
    getAudioContext,
    stopAudioRecording,
    getMixLatencySeconds,
} from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getTempoAtBeat, samplesToBeat, secondsBetweenBeats, type TempoChange } from '../../models/TempoMap';
import { getTimeSignatureAtBeat } from '../../models/TimeSignatureMap';
import { getTransportState } from '../../repositories/transport/getTransportState';
import { playheadClockRef } from '../../stores/playheadClockRef';
import { playheadPositionRef } from '../../stores/playheadPositionRef';
import { playheadSeekRequestRef } from '../../stores/playheadSeekRequestRef';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../stores/timeSignatureMapStore';
import { DEFAULT_TEMPO_BPM } from '../../stores/transportStore';
import { ensureTrackStrips } from '../ensureTrackStrips';
import { nativeRecordingEntry } from '../playheadScheduler/nativeRecordingEntry';

import { completeManualRecording, type ManualTransportHold as TransportHold } from './completeManualRecording';
import { createRecordingCaptureClocks } from './createRecordingCaptureClocks';
import { finishManualRecordingStart } from './finishManualRecordingStart';
import { readTakeTargetAudioTracks } from './readTakeTargetAudioTracks';
import { recordingLifecycle } from './recordingLifecycle';
import { refusesWithoutTakeTarget } from './refusesWithoutTakeTarget';
import { resolveRollStartBeat } from './resolveRollStartBeat';
import { runAfterPreviewOutputRestored } from './runAfterPreviewOutputRestored';
import { scheduleCountInClicks, type CountIn } from './scheduleCountInClicks';
import { startManualTrackCapture } from './startManualTrackCapture';
import { startPlayback } from './startPlayback';
import { stopActiveRecording } from './stopActiveRecording';

import type { startAudioRecording } from '#/modules/AudioEngine/useCases';
import type { TransportState } from '../../models/TransportState';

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

async function beginActualRecording(
    startToken: number,
    anchorBeat: number | undefined,
    transportHold: TransportHold
): Promise<boolean> {
    const ctx = getAudioContext();
    // A terminal belongs to this runtime root, including forks that retain the
    // same clip IDs. Capture the witness before awaiting recorder admission.
    const captureRootIdentity = captureProjectRootIdentity();
    const stillOwnsCaptureRoot = (): boolean => captureProjectRootIdentity() === captureRootIdentity;
    const totalHardwareLatencySec = (ctx.baseLatency || 0) + (ctx.outputLatency || 0);
    const mixLatencySeconds = getMixLatencySeconds();
    const totalLatencySeconds = totalHardwareLatencySec + mixLatencySeconds;
    const audioTracks = readTakeTargetAudioTracks();
    const captureClocks = createManualCaptureClocks(ctx, transportHold);
    // Every producer may publish while another input still awaits permission.
    // Retain the rolling correlation and observe seams before starting any of them.
    if (getTransportState()?.isPlaying) {
        capturePlayingAdmissionClock(transportHold, captureClocks);
    }
    const captureOwners = audioTracks.map((track) =>
        createCaptureOwner(track, captureClocks, transportHold, totalLatencySeconds)
    );
    captureClocks.register();
    const captureSession = createManualCaptureSession(ctx, transportHold, captureClocks, stillOwnsCaptureRoot);
    const recordingStarts = captureOwners.map((owner) =>
        startManualTrackCapture({
            owner,
            startToken,
            anchorBeat,
            isBrowserCarrier: () => captureClocks.nativeClock.read(ctx).carrier === 'browser',
            stillOwnsCaptureRoot,
            onTerminal: (result) => completeOwnerRecording(owner, result, captureSession),
        })
    );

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
    // A take joining playback starts at the audible playhead. A stopped take
    // keeps the requested count-in boundary or the stationary default.
    return finishManualRecordingStart({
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

function beginRecordingAndMaybePlayback(anchorBeat?: number): void {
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
        requestedAtContextSeconds: null,
        rolledAtContextSeconds: null,
        rollLeadBeats: null,
        rollTempoChanges: null,
        rollDefaultTempo: null,
        captureStartSongSeconds: null,
        firstPassContextSeconds: null,
        endedAtContextSeconds: null,
    };
    void beginActualRecording(startToken, anchorBeat, transportHold)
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

/**
 * The punch window grants its crossing detection one scheduler grain (10 ms)
 * before it stops calling the take on time. The count-in's armed start rides
 * the JS timer wheel, whose unloaded wake-up jitter alone is a few
 * milliseconds, so it gets five grains: within this window of the boundary the
 * take still opens on the boundary beat, and beyond it the miss is surfaced
 * instead — a take that begins audibly behind the counted-downbeat is not a
 * take the user asked for.
 */
const COUNT_IN_BOUNDARY_TOLERANCE_SEC = 0.05;

/**
 * Arm the recording start on the audio clock the count-in clicks were
 * scheduled on (ADR 0039: a feature evaluates against the clock that scheduled
 * the sound it is reasoning about).
 *
 * The main thread cannot wake on the audio clock, so a `setTimeout` is only a
 * wake-up hint. On every wake the clock decides: not yet at the boundary (a
 * suspended context freezes it) re-arms for the audio-clock remainder instead
 * of opening the take against a frozen clock; past the boundary within
 * tolerance opens the take anchored on `boundaryBeat`; past the tolerance
 * surfaces the missed count-in rather than silently recording a late take.
 * Cancellation keeps its existing semantics: `stopActiveRecording` clears the
 * pending timer, and the identity guard drops a wake that a cancel or a newer
 * arm somehow left behind.
 *
 * On a desktop build the take opens on the counted downbeat here, and only then
 * does the roll wait for the native session to answer (75–88 ms measured), so
 * the arrangement begins that much behind the click the musician counted to.
 * The take is still placed consistently with the arrangement, which is why this
 * is accepted rather than blocking; the counted downbeat and the arrangement's
 * downbeat can only meet once the session is pre-armed during the count-in, and
 * #4088 tracks that.
 */
function armCountInRecordingStart(countInEndTimeSec: number, countInDurationSec: number, boundaryBeat: number): void {
    let wakeTimerId: ReturnType<typeof setTimeout> | null = null;
    const wake = (): void => {
        if (recordingLifecycle.countInTimerId !== wakeTimerId) {
            return;
        }
        recordingLifecycle.setCountInTimerId(null);
        const now = getAudioContext().currentTime;
        if (now < countInEndTimeSec) {
            wakeTimerId = setTimeout(wake, (countInEndTimeSec - now) * 1000);
            recordingLifecycle.setCountInTimerId(wakeTimerId);
            return;
        }
        if (now - countInEndTimeSec > COUNT_IN_BOUNDARY_TOLERANCE_SEC) {
            notifyUser('Missed the count-in start — recording was not begun. Press record again.', 'warning');
            return;
        }
        beginRecordingAndMaybePlayback(boundaryBeat);
    };
    wakeTimerId = setTimeout(wake, countInDurationSec * 1000);
    recordingLifecycle.setCountInTimerId(wakeTimerId);
}

function refusesWhileDisconnectingClapReturn(): boolean {
    const reason = readNativeClapAuxReturnRecordingRefusal();
    if (!reason) {
        return false;
    }
    notifyUser(reason, 'warning');
    return true;
}

function startCountInRecording(state: TransportState, previewReady: Promise<void> | undefined): void {
    // The count-in establishes the pulse the musician is about to play to, so
    // it takes the meter *and* the tempo in force where recording begins —
    // the convention every transport that offers a count-off follows. Both
    // come from the timeline maps: the transport's own numerator and tempo
    // are only the project defaults, and a map change at or before the record
    // point overrides them.
    const { numerator, denominator } = getTimeSignatureAtBeat(
        timeSignatureMapStore.value?.changes ?? [],
        state.playheadPosition,
        state.timeSignatureNumerator,
        state.timeSignatureDenominator
    );
    const countInTempo = getTempoAtBeat(tempoMapStore.value?.changes ?? [], state.playheadPosition, state.tempo);
    // A meter counts `numerator` beats of the denominator's note value, and
    // tempo is quarter notes per minute, so a count-in beat lasts
    // `4 / denominator` quarter notes. Treating the numerator as a count of
    // quarter notes made a 6/8 count-in six quarters long — twice the bar it
    // was counting — and, before the tempo lookup above, it ran at the base
    // tempo rather than the one the recording starts at.
    const secondsPerCountInBeat = (60 / countInTempo) * (4 / denominator);
    const countInBeats = state.countInBars * numerator;

    // Surface a failed resume rather than swallowing it: if the context stays
    // suspended the count-in clicks are inaudible, so warn the user to re-arm.
    Promise.resolve(resumeEngine()).catch((error: unknown) => {
        logger.warn(new Error('Audio engine resume failed on count-in', { cause: error }));
        notifyUser('Audio is still suspended — click anywhere to enable sound.', 'warning');
    });
    const strips = ensureTrackStrips();
    if (strips.status === 'failed') {
        logger.warn(`Count-in recording rejected: ${strips.reason}`);
        notifyUser(`Recording could not start: ${strips.reason}. Try again.`, 'error');
        return;
    }

    const countIn: CountIn = {
        beats: countInBeats,
        beatsPerBar: numerator,
        secondsPerBeat: secondsPerCountInBeat,
        volume: state.metronomeVolume ?? 0.5,
    };
    runAfterPreviewOutputRestored(previewReady, () => {
        const { endTimeSec, durationSec } = scheduleCountInClicks(countIn);
        armCountInRecordingStart(endTimeSec, durationSec, state.playheadPosition);
    });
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
        startCountInRecording(state, preview.ready);
        return;
    }

    beginRecordingAndMaybePlayback();
}
