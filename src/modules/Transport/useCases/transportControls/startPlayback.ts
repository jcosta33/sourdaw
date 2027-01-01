import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { readNativeClapAuxReturnRecordingRefusal } from '#/modules/AudioEngine/stores';
import { AudioEngineToken, nativeLiveGraphSessionOffered, resumeEngine } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getTransportState } from '../../repositories/transport/getTransportState';
import { updateTransportState } from '../../repositories/transport/updateTransportState';
import { holdPlayheadClock, releasePlayheadClockHold } from '../../stores/playheadClockRef';
import { playheadPositionRef } from '../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../stores/playheadWrapCountRef';
import { timeSignatureMapStore } from '../../stores/timeSignatureMapStore';
import { ensureTrackStrips } from '../ensureTrackStrips';
import { claimSchedulerSession } from '../playheadScheduler/claimSchedulerSession';
import { opensPunchIn } from '../playheadScheduler/opensPunchIn';
import { prepareInitialBrowserPlayback } from '../playheadScheduler/prepareInitialBrowserPlayback';
import { schedulerSession } from '../playheadScheduler/schedulerSession';
import { startPlayheadScheduler } from '../playheadScheduler/startPlayheadScheduler';

import { captureTransportMapsWitness } from './captureTransportMapsWitness';
import { recordingLifecycle } from './recordingLifecycle';
import { resolveRollStartBeat } from './resolveRollStartBeat';
import { startNativeSessionAtBeat } from './startNativeSessionAtBeat';
import { createNativeSessionHold, type HoldRelease } from './startSchedulerWhenNativeSessionSettles';
import { stopPlayback } from './stopPlayback';

import type { TransportState } from '../../models/TransportState';

/**
 * Resolves once the scheduler start has been decided, so a caller that has to
 * know when the transport actually rolled — a take opened from a stopped
 * transport, whose buffer is placed against that instant — can wait for it. A
 * browser build prepares its first window before admitting the roll; a desktop
 * build decides when the native session settles or the hold cap expires.
 */
export const startPlayback = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        async function startPlayback(
            onRoll?: (contextSeconds: number, beat: number) => void,
            options?: Readonly<{ countIn: true }>
        ): Promise<void> {
            audioEngine.beginAudioPreviewIntent().release();
            try {
                await startPlaybackRequest(onRoll, options);
            } catch (error) {
                // Gesture callers do not await this admission. Early setup failures
                // happened before the roll was published; report them here so the
                // new asynchronous boundary cannot turn a thrown setup error into an
                // unobserved rejection.
                logger.error(new Error('Playback start failed', { cause: error }));
                notifyUser('Playback could not start. Press Play again.', 'error');
            }
        }
);

/**
 * Whether Play must let an earlier gesture's closing take land before it takes
 * its programme witness. The take commits into the stores the witness compares,
 * so landing during preparation would read as a project change and refuse the
 * Play (#5998). Only a Play whose first window punches in waits: its recorder
 * start waits behind that same flush anyway, while any other Play rolls at once.
 */
function awaitsClosingTake(state: TransportState, startBeat: number): boolean {
    return recordingLifecycle.isClosingRecording() && opensPunchIn(state, startBeat);
}

async function startBrowserPlayback(options: {
    state: TransportState;
    startPosition: number;
    generation: number;
    requestRoot: ReturnType<typeof captureProjectRootIdentity>;
    onRoll?: (contextSeconds: number, beat: number) => void;
}): Promise<void> {
    const { state, startPosition, generation, requestRoot, onRoll } = options;
    function stillOwnsRequest(): boolean {
        return (
            schedulerSession.generation === generation &&
            captureProjectRootIdentity() === requestRoot &&
            getTransportState()?.isPlaying === true
        );
    }
    async function refuseCurrentRequest(): Promise<void> {
        if (stillOwnsRequest()) {
            await stopPlayback();
            notifyUser('Playback changed while preparing. Press Play again.', 'warning');
        }
    }
    try {
        // The held playhead covers the wait.
        if (awaitsClosingTake(state, startPosition)) {
            await recordingLifecycle.waitUntilRecordingClosed();
        }
        if (!stillOwnsRequest()) {
            return;
        }
        const prepared = prepareInitialBrowserPlayback(generation);
        if (!prepared) {
            await refuseCurrentRequest();
            return;
        }
        // The scheduler settles recording and programme readiness before
        // admitting its one future roll anchor.
        const started = await startPlayheadScheduler(prepared, onRoll);
        if (started !== true) {
            await refuseCurrentRequest();
        }
    } catch (error) {
        logger.error(new Error('Playback preparation failed', { cause: error }));
        await refuseCurrentRequest();
    } finally {
        releasePlayheadClockHold(generation);
    }
}

function readPlaybackStartState(): TransportState | null {
    const state = getTransportState();
    // A duplicate Play would re-snap the running scheduler's audio clock.
    if (!state || state.isPlaying) {
        return null;
    }
    if (!state.punchInEnabled || state.punchOutBeat <= state.punchInBeat) {
        return state;
    }
    // Punch can open a take from Play without an ordinary Record gesture.
    const reason = readNativeClapAuxReturnRecordingRefusal();
    if (reason) {
        notifyUser(reason, 'warning');
        return null;
    }
    return state;
}

async function startPlaybackRequest(
    onRoll?: (contextSeconds: number, beat: number) => void,
    options?: Readonly<{ countIn: true }>
): Promise<void> {
    const state = readPlaybackStartState();
    if (!state) {
        return;
    }

    // The play gesture is the user activation that lets a suspended AudioContext
    // resume. If resume rejects, the context stays suspended (no audio), so
    // surface it instead of firing-and-forgetting; the rest of the transport
    // still advances. (Wrapped in Promise.resolve so the chain is robust to a
    // resume that returns synchronously.)
    Promise.resolve(resumeEngine()).catch((error: unknown) => {
        logger.warn(new Error('Audio engine resume failed on playback start', { cause: error }));
        notifyUser('Audio is still suspended — click anywhere to enable sound.', 'warning');
    });
    const strips = ensureTrackStrips({ collectHostedEffectActivations: true });
    if (strips.status === 'failed') {
        logger.warn(`Playback start rejected: ${strips.reason}`);
        notifyUser(`Playback could not start: ${strips.reason}. Press Play again.`, 'error');
        return;
    }

    const startPosition = resolveRollStartBeat(state, timeSignatureMapStore.value?.changes ?? []);
    const isDesktop = nativeLiveGraphSessionOffered();
    // Claimed before anything async so any session still ticking — one a pause
    // left running because its teardown is deferred behind a recording flush —
    // is retired now instead of advancing the playhead through the wait.
    const generation = claimSchedulerSession();
    const requestRoot = captureProjectRootIdentity();
    holdPlayheadClock(generation, startPosition);

    updateTransportState({ isPlaying: true, playheadPosition: startPosition });
    playheadPositionRef.current = startPosition;
    // The store position above is the new roll's epoch, and the wrap count
    // must describe the same roll from this instant: the scheduler that
    // resets it starts only after the native-session hold (up to its 250 ms
    // cap), and a capture in the hold would otherwise bound old events by the
    // dead roll's wraps instead of the fresh epoch.
    playheadWrapCountRef.current = 0;

    if (!isDesktop) {
        await startBrowserPlayback({ state, startPosition, generation, requestRoot, onRoll });
        return;
    }

    // Held: the scheduler below waits for the native session's `beforeRoll`
    // (or the hold cap), so nothing sounds ahead of the engine. The holder is
    // written once if the hold cap releases Web Audio before the session rolls,
    // letting the late roll wait for or project forward from that anchor.
    const release: HoldRelease = { contextSeconds: null };
    const hold = createNativeSessionHold({ generation, requestRoot, startPosition, release, onRoll });
    type HeldTransport = Extract<Parameters<typeof startNativeSessionAtBeat>[2], { kind: 'held' }>;
    const sessionTransport: {
        kind: 'held';
        webAudioRollingSince: () => number | null;
        beforeRoll: () => Promise<boolean>;
        countIn?: HeldTransport['countIn'];
    } = {
        kind: 'held',
        webAudioRollingSince: () => release.contextSeconds,
        beforeRoll: hold.beforeRoll,
    };
    if (options?.countIn) {
        sessionTransport.countIn = {
            stillOwnsRequest: hold.stillOwnsRequest,
            mapsCurrent: captureTransportMapsWitness(),
        };
    }
    try {
        const session = startNativeSessionAtBeat(
            startPosition,
            state.tempo,
            sessionTransport,
            strips.hostedEffectActivations
        );
        await hold.settle(session);
    } catch (error) {
        await handleNativePlaybackStartError(error, requestRoot, generation);
    } finally {
        releasePlayheadClockHold(generation);
    }
}

async function handleNativePlaybackStartError(
    error: unknown,
    requestRoot: ReturnType<typeof captureProjectRootIdentity>,
    generation: number
): Promise<void> {
    logger.error(new Error('Playback scheduler failed to start', { cause: error }));
    // Stop only this request, never a successor claimed during the wait.
    if (
        captureProjectRootIdentity() !== requestRoot ||
        getTransportState()?.isPlaying !== true ||
        schedulerSession.generation !== generation
    ) {
        return;
    }
    try {
        await stopPlayback();
    } catch (stopError) {
        logger.error(new Error('Playback cleanup failed after scheduler startup', { cause: stopError }));
    }
    notifyUser('Playback could not start. Press Play again.', 'error');
}
