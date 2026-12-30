import { logger } from '#/infra/logger/appLogger';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

import { readEngineMasterPcm } from '../../repositories/engineTransport/readEngineMasterPcm';
import { resetEngineMasterPcm } from '../../repositories/engineTransport/resetEngineMasterPcm';
import {
    createMasterDisplayAnalysers,
    type MasterDisplayAnalysers,
} from '../../repositories/webAudioEngine/createMasterDisplayAnalysers';
import { nativeEnginePlayheadFeed } from '../livePlayback/nativeEnginePlayheadFeedState';
import { nativeLiveGraphSession } from '../livePlayback/nativeLiveGraphSessionState';

import { readAudioEngine } from './readAudioEngine';

const NATIVE_MASTER_PCM_FEED_ID = 'audio-engine/native-master-pcm-display';
const MAX_POLL_FRAMES = 8_192;
const PUMP_IDLE_TIMEOUT_MS = 250;
const PCM_RECENT_MS = 250;
const RESET_WARN_INTERVAL_MS = 10_000;

type MasterFeedState = {
    composite: MasterDisplayAnalysers | null;
    failedCompositeContext: BaseAudioContext | null;
    running: boolean;
    epoch: number;
    readInFlight: boolean;
    resetInFlight: boolean;
    pendingRustReset: boolean;
    observedFeedEpoch: number;
    observedRearmEpoch: number;
    lastConsumerAt: number;
    lastPcmWriteAt: number | null;
    lastResetWarnAt: number | null;
    leftBuffer: Float32Array | null;
    rightBuffer: Float32Array | null;
};

const state: MasterFeedState = {
    composite: null,
    failedCompositeContext: null,
    running: false,
    epoch: 0,
    readInFlight: false,
    resetInFlight: false,
    pendingRustReset: false,
    observedFeedEpoch: -1,
    observedRearmEpoch: -1,
    lastConsumerAt: 0,
    lastPcmWriteAt: null,
    lastResetWarnAt: null,
    leftBuffer: null,
    rightBuffer: null,
};

function isNativeMasterFeedActive(): boolean {
    return nativeLiveGraphSession.audibleCarrier && nativeEnginePlayheadFeed.running;
}

function isPumpIdle(): boolean {
    return performance.now() - state.lastConsumerAt > PUMP_IDLE_TIMEOUT_MS;
}

function stopPump(): void {
    if (state.running) {
        animationScheduler.unregister(NATIVE_MASTER_PCM_FEED_ID);
    }
    state.running = false;
    state.lastPcmWriteAt = null;
    // Invalidate outstanding read/reset completions. `readInFlight` and
    // `resetInFlight` clear only in their own `.finally`, so a retired request
    // can never overlap a same-kind operation of a new run.
    state.epoch += 1;
}

function disposeComposite(): void {
    if (state.composite) {
        state.composite.dispose();
    }
    state.composite = null;
    state.lastPcmWriteAt = null;
}

function hasDiscontinuityChanged(): boolean {
    return (
        state.observedFeedEpoch !== nativeEnginePlayheadFeed.epoch ||
        state.observedRearmEpoch !== nativeEnginePlayheadFeed.rearmEpoch
    );
}

function syncDiscontinuityIfNeeded(): void {
    if (!hasDiscontinuityChanged() || !state.composite) {
        return;
    }
    state.observedFeedEpoch = nativeEnginePlayheadFeed.epoch;
    state.observedRearmEpoch = nativeEnginePlayheadFeed.rearmEpoch;
    // Bump the pump epoch and flush SAB before draining Rust: any poll already in
    // flight from before the discontinuity fails its epoch check on settle.
    state.epoch += 1;
    state.pendingRustReset = true;
    state.composite.ring.flush();
    state.lastPcmWriteAt = null;
}

function reportResetFailure(error: unknown): void {
    const now = performance.now();

    if (state.lastResetWarnAt !== null && now - state.lastResetWarnAt < RESET_WARN_INTERVAL_MS) {
        return;
    }

    state.lastResetWarnAt = now;
    logger.warn('[AudioEngine] native master PCM ring reset failed:', error);
}

function runRustResetStep(): void {
    if (!state.pendingRustReset || state.resetInFlight) {
        return;
    }
    const epoch = state.epoch;
    state.resetInFlight = true;
    void resetEngineMasterPcm()
        .then(() => {
            // Only a reset that finished for the still-live epoch may release
            // normal reads; otherwise `pendingRustReset` stays set for a retry.
            if (state.epoch === epoch && state.running) {
                state.pendingRustReset = false;
                state.lastResetWarnAt = null;
            }
            return;
        })
        .catch((error: unknown) => {
            reportResetFailure(error);
        })
        .finally(() => {
            state.resetInFlight = false;
        });
}

function ownsCurrentRead(
    epoch: number,
    feedEpoch: number,
    rearmEpoch: number,
    composite: MasterDisplayAnalysers
): boolean {
    return (
        state.epoch === epoch &&
        nativeEnginePlayheadFeed.epoch === feedEpoch &&
        nativeEnginePlayheadFeed.rearmEpoch === rearmEpoch &&
        state.running &&
        state.composite === composite
    );
}

function startNormalReadIfReady(composite: MasterDisplayAnalysers): void {
    if (state.readInFlight) {
        return;
    }
    const left = state.leftBuffer;
    const right = state.rightBuffer;
    if (!left || !right) {
        return;
    }
    const epoch = state.epoch;
    const feedEpoch = nativeEnginePlayheadFeed.epoch;
    const rearmEpoch = nativeEnginePlayheadFeed.rearmEpoch;
    state.readInFlight = true;
    void readEngineMasterPcm(MAX_POLL_FRAMES, left, right)
        .then((chunk) => {
            if (
                ownsCurrentRead(epoch, feedEpoch, rearmEpoch, composite) &&
                chunk.frames > 0 &&
                isNativeMasterFeedActive()
            ) {
                composite.ring.write(left, right, chunk.frames, chunk.sampleRate);
                state.lastPcmWriteAt = performance.now();
            }
            return;
        })
        .catch((error: unknown) => {
            logger.warn('[AudioEngine] native master PCM poll failed:', error);
        })
        .finally(() => {
            state.readInFlight = false;
        });
}

function pollMasterPcmOnce(): void {
    if (!state.running) {
        return;
    }
    if (!isNativeMasterFeedActive()) {
        stopPump();
        return;
    }
    if (isPumpIdle()) {
        stopPump();
        return;
    }
    const composite = state.composite;
    if (!composite) {
        stopPump();
        return;
    }

    syncDiscontinuityIfNeeded();
    runRustResetStep();
    if (state.pendingRustReset || state.resetInFlight) {
        return;
    }
    startNormalReadIfReady(composite);
}

function startPump(composite: MasterDisplayAnalysers): void {
    if (state.running && state.composite === composite) {
        return;
    }
    if (!state.leftBuffer || !state.rightBuffer) {
        state.leftBuffer = new Float32Array(MAX_POLL_FRAMES);
        state.rightBuffer = new Float32Array(MAX_POLL_FRAMES);
    }
    state.observedFeedEpoch = nativeEnginePlayheadFeed.epoch;
    state.observedRearmEpoch = nativeEnginePlayheadFeed.rearmEpoch;
    state.lastConsumerAt = performance.now();
    // Cold start / restart after idle: drain the Rust rings the callback filled
    // while nobody read them before issuing any normal PCM poll.
    state.pendingRustReset = true;
    state.lastResetWarnAt = null;
    state.epoch += 1;
    state.running = true;
    composite.ring.flush();
    state.lastPcmWriteAt = null;
    animationScheduler.register(NATIVE_MASTER_PCM_FEED_ID, pollMasterPcmOnce);
}

/**
 * Whether native PCM was lately written towards the composite. Until it is, after a start or a flush,
 * the composite's analysers hear nothing of the native output.
 */
export function hasRecentNativeMasterPcm(): boolean {
    return state.lastPcmWriteAt !== null && performance.now() - state.lastPcmWriteAt <= PCM_RECENT_MS;
}

/**
 * Resolve the composite whole-mix display analysers when the native engine is
 * the audible carrier and its playhead feed is running, or `null` otherwise.
 *
 * Active-only switching: callers fall back to the Web Audio engine's own master
 * analysers whenever this returns `null`, so Web Audio mode, tests on mock
 * engines without native sessions, and contexts without worklet support are
 * untouched. Views re-call the getters every animation frame, so switching
 * between the two sets needs no subscription and no React re-render.
 */
export function getNativeMasterDisplayAnalysers(): MasterDisplayAnalysers | null {
    if (!isNativeMasterFeedActive()) {
        state.failedCompositeContext = null;
        if (state.running) {
            stopPump();
        }
        return null;
    }

    const engine = readAudioEngine();
    if (state.composite && state.composite.context !== engine.context) {
        stopPump();
        disposeComposite();
    }

    if (state.failedCompositeContext === engine.context) {
        return null;
    }

    let composite = state.composite;
    if (!composite) {
        composite = createMasterDisplayAnalysers(engine);
        if (!composite) {
            state.failedCompositeContext = engine.context;
            return null;
        }
        state.composite = composite;
        state.failedCompositeContext = null;
    }

    state.lastConsumerAt = performance.now();
    startPump(composite);
    return composite;
}
