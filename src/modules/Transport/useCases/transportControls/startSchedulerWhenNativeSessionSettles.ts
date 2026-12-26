/**
 * Hold and synchronize the Web Audio transport start with the native session.
 *
 * ── Why a play waits at all ───────────────────────────────────────────────
 *
 * A play on a desktop build starts two carriers of one arrangement, and they
 * have to open at the same position: the session's MIDI arm queues the note
 * pass from the beat play opens on, and the engine delivers only the notes at
 * or after the block it starts rendering. The session's own start costs several
 * awaited round trips, so the two do not naturally coincide. Waiting inside
 * the session's `beforeRoll` lets Web Audio prepare and emit its first window
 * at one future audio-clock anchor BEFORE starting the scheduler timer Worker,
 * wait for that anchor, and release the native engine to roll right on it.
 *
 * ── Why the generation, root, and `isPlaying` as well ─────────────────────
 *
 * The wait spans a gesture the musician can end. `schedulerSession.generation`
 * is the identity every ending bumps — `stopPlayheadScheduler` (stop, pause and
 * a seek taken while playing), `disposePlayheadScheduler`, and an un-prepared
 * `startPlayheadScheduler` — so comparing it makes a stop, pause, seek or
 * dispose landing inside the hold leave the transport alone. The project root
 * catches a branch switch that kept the same generation. `isPlaying` is still
 * required alongside both because `pausePlayback` clears the flag straight away
 * and only bumps the generation behind its recording flush.
 */

import { getAudioContext } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getTransportState } from '../../repositories/transport/getTransportState';
import { transportStore } from '../../stores/transportStore';
import { opensPunchIn } from '../playheadScheduler/opensPunchIn';
import { prepareInitialBrowserPlayback } from '../playheadScheduler/prepareInitialBrowserPlayback';
import { SCHEDULE_AHEAD_SECONDS } from '../playheadScheduler/projectLoopSeamWindow';
import { schedulerSession } from '../playheadScheduler/schedulerSession';
import { startPlayheadScheduler } from '../playheadScheduler/startPlayheadScheduler';

import { recordingLifecycle } from './recordingLifecycle';
import { stopPlayback } from './stopPlayback';

import type { TransportState } from '../../models/TransportState';

/**
 * The nightly desktop-latency record measures the roll landing 75–88 ms after
 * the click, so the cap sits at about three times that: an addon that hangs
 * cannot silence Play, it only costs this long before the transport falls back
 * to starting Web Audio without the engine's answer.
 *
 * Falling back is not leaving the engine behind. The session is told the
 * future anchor Web Audio emitted at, so its roll — still ahead of it on a
 * start this slow — either waits until that anchor (if it catches up early) or
 * projects forward from it and locates there.
 */
const NATIVE_SESSION_HOLD_CAP_MS = 250;

/**
 * Bounded extra wait budget beyond the scheduled lead so a context that resumes
 * late during the lead converges onto the shared anchor, while a frozen clock
 * exits after the initial lead sleep so native playback never hangs.
 */
const MAX_SHARED_ANCHOR_LEAD_MS = SCHEDULE_AHEAD_SECONDS * 1000;
const SHARED_ANCHOR_WAIT_CAP_MS = 150;

/**
 * Where this hold ended, written once and read by the session's roll.
 *
 * A mutable holder rather than a return value: the session was started before
 * the hold opened, so the only channel back into it is one both sides hold.
 * `null` means the hold still stands and Web Audio is not rolling ahead of the
 * engine.
 */
export type HoldRelease = { contextSeconds: number | null };

export type NativeSessionHoldOptions = Readonly<{
    generation: number;
    requestRoot: ReturnType<typeof captureProjectRootIdentity>;
    startPosition: number;
    release: HoldRelease;
    onRoll?: (contextSeconds: number, beat: number) => void;
}>;

type AdmissionMode = 'before-roll' | 'hold-released';

type AdmissionResult = Readonly<{
    admitted: boolean;
    anchorSeconds: number | null;
    emitContextSeconds: number;
}>;

function awaitsClosingTake(state: TransportState, startBeat: number): boolean {
    return recordingLifecycle.isClosingRecording() && opensPunchIn(state, startBeat);
}

function sleepCancelable(ms: number, stillOwnsRequest: () => boolean): Promise<void> {
    return new Promise((resolve) => {
        let settled = false;
        let timerId: ReturnType<typeof setTimeout> | null = null;
        let unsubscribe: (() => void) | null = null;

        function finish(): void {
            if (settled) {
                return;
            }
            settled = true;
            if (timerId !== null) {
                clearTimeout(timerId);
                timerId = null;
            }
            unsubscribe?.();
            unsubscribe = null;
            resolve();
        }

        unsubscribe = transportStore.subscribe(() => {
            if (!stillOwnsRequest()) {
                finish();
            }
        });
        if (!stillOwnsRequest()) {
            finish();
            return;
        }
        timerId = setTimeout(finish, ms);
    });
}

async function waitForSharedAnchor(
    anchorSeconds: number,
    emitContextSeconds: number,
    stillOwnsRequest: () => boolean
): Promise<void> {
    const nowAtStart = getAudioContext().currentTime;
    if (nowAtStart < emitContextSeconds || nowAtStart >= anchorSeconds || !stillOwnsRequest()) {
        return;
    }
    const maxWaitMs = MAX_SHARED_ANCHOR_LEAD_MS + SHARED_ANCHOR_WAIT_CAP_MS;
    let waitedMs = 0;
    let previousRead = nowAtStart;
    let nextSleepMs = Math.min(MAX_SHARED_ANCHOR_LEAD_MS, Math.ceil((anchorSeconds - nowAtStart) * 1000));
    while (nextSleepMs > 0 && waitedMs < maxWaitMs && stillOwnsRequest()) {
        const stepMs = Math.min(nextSleepMs, maxWaitMs - waitedMs);
        await sleepCancelable(stepMs, stillOwnsRequest);
        waitedMs += stepMs;
        if (!stillOwnsRequest()) {
            return;
        }
        const now = getAudioContext().currentTime;
        // Frozen/suspended or backward-jumped clock: stop waiting immediately.
        if (now <= previousRead || now >= anchorSeconds) {
            return;
        }
        previousRead = now;
        nextSleepMs = Math.ceil((anchorSeconds - now) * 1000);
    }
}

async function runNativeHoldAdmission(
    options: NativeSessionHoldOptions,
    mode: AdmissionMode,
    stillOwnsRequest: () => boolean
): Promise<AdmissionResult> {
    const { generation, startPosition, release, onRoll } = options;
    const markHoldReleased = mode === 'hold-released';

    function notAdmitted(): AdmissionResult {
        return {
            admitted: false,
            anchorSeconds: null,
            emitContextSeconds: getAudioContext().currentTime,
        };
    }

    async function refuseCurrentRequest(): Promise<void> {
        if (stillOwnsRequest()) {
            await stopPlayback();
            notifyUser('Playback changed while preparing. Press Play again.', 'warning');
        }
    }

    const state = getTransportState();
    if (!state || !stillOwnsRequest()) {
        return notAdmitted();
    }
    if (awaitsClosingTake(state, startPosition)) {
        await recordingLifecycle.waitUntilRecordingClosed();
    }
    if (!stillOwnsRequest()) {
        return notAdmitted();
    }

    const prepared = prepareInitialBrowserPlayback(generation);
    if (!prepared) {
        await refuseCurrentRequest();
        return notAdmitted();
    }

    let admittedAnchorSeconds: number | null = null;
    let emitContextSeconds = getAudioContext().currentTime;
    function handleRoll(contextSeconds: number, beat: number): void {
        admittedAnchorSeconds = contextSeconds;
        emitContextSeconds = getAudioContext().currentTime;
        if (markHoldReleased) {
            release.contextSeconds = contextSeconds;
        }
        onRoll?.(contextSeconds, beat);
    }

    let started: boolean;
    try {
        started = await startPlayheadScheduler(prepared, handleRoll);
    } catch (error) {
        if (markHoldReleased) {
            release.contextSeconds = null;
        }
        throw error;
    }
    if (started !== true) {
        if (markHoldReleased) {
            release.contextSeconds = null;
        }
        await refuseCurrentRequest();
        return notAdmitted();
    }
    if (markHoldReleased && release.contextSeconds === null) {
        release.contextSeconds = getAudioContext().currentTime;
    }
    return { admitted: true, anchorSeconds: admittedAnchorSeconds, emitContextSeconds };
}

export function createNativeSessionHold(options: NativeSessionHoldOptions) {
    const { generation, requestRoot } = options;
    let capTimerId: ReturnType<typeof setTimeout> | null = null;
    let admissionPromise: Promise<AdmissionResult> | null = null;
    let beforeRollEntered = false;

    function clearCapTimer(): void {
        if (capTimerId !== null) {
            clearTimeout(capTimerId);
            capTimerId = null;
        }
    }

    function stillOwnsRequest(): boolean {
        return (
            schedulerSession.generation === generation &&
            captureProjectRootIdentity() === requestRoot &&
            getTransportState()?.isPlaying === true
        );
    }

    function admitInitialWebAudio(mode: AdmissionMode): Promise<AdmissionResult> {
        admissionPromise ??= runNativeHoldAdmission(options, mode, stillOwnsRequest);
        return admissionPromise;
    }

    async function beforeRoll(): Promise<boolean> {
        beforeRollEntered = true;
        clearCapTimer();
        if (!stillOwnsRequest()) {
            return false;
        }
        const result = await admitInitialWebAudio('before-roll');
        if (!result.admitted || !stillOwnsRequest()) {
            return false;
        }
        if (result.anchorSeconds !== null) {
            await waitForSharedAnchor(result.anchorSeconds, result.emitContextSeconds, stillOwnsRequest);
        }
        return stillOwnsRequest();
    }

    async function settle(session: Promise<void>): Promise<void> {
        if (beforeRollEntered) {
            await session;
            if (admissionPromise !== null) {
                await admissionPromise;
            }
            return;
        }
        const holdCap = new Promise<void>((resolve) => {
            capTimerId = setTimeout(resolve, NATIVE_SESSION_HOLD_CAP_MS);
        });
        try {
            await Promise.race([session, holdCap]);
        } finally {
            clearCapTimer();
        }

        if (admissionPromise !== null) {
            await admissionPromise;
            return;
        }
        if (!stillOwnsRequest()) {
            return;
        }
        await admitInitialWebAudio('hold-released');
    }

    return { beforeRoll, settle, stillOwnsRequest };
}
