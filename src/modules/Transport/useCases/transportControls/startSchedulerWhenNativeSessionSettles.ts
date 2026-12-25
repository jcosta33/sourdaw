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
import { opensPunchIn } from '../playheadScheduler/opensPunchIn';
import { prepareInitialBrowserPlayback } from '../playheadScheduler/prepareInitialBrowserPlayback';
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
 * Bounded follow-up wait if the audio clock moved during the initial lead wait
 * without yet reaching the shared anchor (timer jitter or slight clock skew).
 * A frozen/suspended clock returns immediately after the initial lead wait so
 * native playback never hangs.
 */
const SHARED_ANCHOR_WAIT_CAP_MS = 50;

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

function sleepMs(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

async function waitForSharedAnchor(
    anchorSeconds: number,
    emitContextSeconds: number,
    stillOwnsRequest: () => boolean
): Promise<void> {
    const initialLeadMs = (anchorSeconds - getAudioContext().currentTime) * 1000;
    if (initialLeadMs <= 0) {
        return;
    }
    await sleepMs(Math.ceil(initialLeadMs));
    if (!stillOwnsRequest()) {
        return;
    }
    const nowAfterLead = getAudioContext().currentTime;
    if (nowAfterLead <= emitContextSeconds || nowAfterLead >= anchorSeconds) {
        return;
    }
    const remainingMs = Math.min(SHARED_ANCHOR_WAIT_CAP_MS, Math.ceil((anchorSeconds - nowAfterLead) * 1000));
    if (remainingMs > 0) {
        await sleepMs(remainingMs);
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

    const started = await startPlayheadScheduler(prepared, handleRoll);
    if (started !== true) {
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

    async function beforeRoll(): Promise<void> {
        clearCapTimer();
        if (!stillOwnsRequest()) {
            return;
        }
        const result = await admitInitialWebAudio('before-roll');
        if (result.admitted && result.anchorSeconds !== null && stillOwnsRequest()) {
            await waitForSharedAnchor(result.anchorSeconds, result.emitContextSeconds, stillOwnsRequest);
        }
    }

    async function settle(session: Promise<void>): Promise<void> {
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

    return { beforeRoll, settle };
}
