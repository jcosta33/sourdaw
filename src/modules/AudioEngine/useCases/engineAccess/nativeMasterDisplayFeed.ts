import { logger } from '#/infra/logger/appLogger';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

import { readEngineMasterPcm } from '../../repositories/engineTransport/readEngineMasterPcm';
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

type MasterFeedState = {
    composite: MasterDisplayAnalysers | null;
    running: boolean;
    epoch: number;
    inFlightEpoch: number | null;
    observedSessionEpoch: number;
    lastConsumerAt: number;
    leftBuffer: Float32Array | null;
    rightBuffer: Float32Array | null;
};

const state: MasterFeedState = {
    composite: null,
    running: false,
    epoch: 0,
    inFlightEpoch: null,
    observedSessionEpoch: -1,
    lastConsumerAt: 0,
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
    // Bump the epoch so an unanswered request from this run is dropped on
    // settlement; leave `inFlightEpoch` as its own epoch number so the stale
    // `.finally` cannot clear a newer run's latch.
    state.epoch += 1;
}

function disposeComposite(): void {
    if (state.composite) {
        state.composite.dispose();
    }
    state.composite = null;
}

function pollMasterPcmOnce(): void {
    if (!state.running) {
        return;
    }
    // Self-termination checks run before the in-flight early return so an
    // unanswered IPC round trip can never pin a stopped or unobserved pump.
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
    if (state.observedSessionEpoch !== nativeEnginePlayheadFeed.epoch) {
        state.observedSessionEpoch = nativeEnginePlayheadFeed.epoch;
        composite.ring.flush();
    }

    const epoch = state.epoch;
    if (state.inFlightEpoch === epoch) {
        return;
    }
    const left = state.leftBuffer;
    const right = state.rightBuffer;
    if (!left || !right) {
        return;
    }

    state.inFlightEpoch = epoch;
    void readEngineMasterPcm(MAX_POLL_FRAMES, left, right)
        .then((chunk) => {
            if (state.epoch !== epoch || !state.running || state.composite !== composite) {
                return;
            }
            if (chunk.frames > 0 && isNativeMasterFeedActive()) {
                composite.ring.write(left, right, chunk.frames, chunk.sampleRate);
            }
        })
        .catch((error: unknown) => {
            logger.warn('[AudioEngine] native master PCM poll failed:', error);
        })
        .finally(() => {
            if (state.inFlightEpoch === epoch) {
                state.inFlightEpoch = null;
            }
        });
}

function startPump(composite: MasterDisplayAnalysers): void {
    if (state.running && state.composite === composite) {
        return;
    }
    if (!state.leftBuffer || !state.rightBuffer) {
        state.leftBuffer = new Float32Array(MAX_POLL_FRAMES);
        state.rightBuffer = new Float32Array(MAX_POLL_FRAMES);
    }
    state.epoch += 1;
    state.observedSessionEpoch = nativeEnginePlayheadFeed.epoch;
    state.lastConsumerAt = performance.now();
    state.running = true;
    composite.ring.flush();
    animationScheduler.register(NATIVE_MASTER_PCM_FEED_ID, pollMasterPcmOnce);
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

    let composite = state.composite;
    if (!composite) {
        composite = createMasterDisplayAnalysers(engine);
        if (!composite) {
            return null;
        }
        state.composite = composite;
    }

    state.lastConsumerAt = performance.now();
    startPump(composite);
    return composite;
}
