import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

import { getAudioDeviceRuntimeSink } from '../../engine/audioDeviceRuntimeSink';

import { nativeEnginePlayheadFeed, NATIVE_ENGINE_PLAYHEAD_FEED_ID } from './nativeEnginePlayheadFeedState';
import { nativeRecordingCaptureClockState } from './nativeRecordingCaptureClock';
import { resetGlutenModulationRecovery } from './resetGlutenModulationRecovery';

/**
 * Stop reading, and forget the last position read.
 *
 * Forgetting matters: a reading kept across a stop would still answer while the
 * engine is parked, and the next play would open on the position the previous
 * one ended at.
 */
export function stopNativeEnginePlayheadFeed(): void {
    resetGlutenModulationRecovery();
    if (!nativeEnginePlayheadFeed.running) {
        return;
    }
    nativeEnginePlayheadFeed.running = false;
    // End this run. Whatever it still has in flight now answers to nobody, so
    // a restart inside that round trip cannot inherit its position.
    nativeEnginePlayheadFeed.epoch += 1;
    nativeEnginePlayheadFeed.reading = null;
    nativeRecordingCaptureClockState.reset();
    animationScheduler.unregister(NATIVE_ENGINE_PLAYHEAD_FEED_ID);
    // No poll remains to publish the empty map that ends this source. Clear it
    // through the same sink the poll publishes through, so the panel falls back
    // to the web twin instead of holding the last native reading.
    getAudioDeviceRuntimeSink().updateNativeFermenterTelemetry({});
}
