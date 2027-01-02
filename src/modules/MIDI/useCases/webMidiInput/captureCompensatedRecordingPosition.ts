import { getMixLatencySeconds, readAudioEngine } from '#/modules/AudioEngine/useCases';

import { recordedControllerTakeState } from '../../repositories/webMidi/recordedControllerTakeState';

import { captureEventPositionAt } from './captureEventBeat';

/** The same heard-instant latency basis recorded notes and controllers use. */
export function captureCompensatedRecordingPosition(audioTime: number): {
    beat: number;
    passIndex: number;
} {
    const context = readAudioEngine().context;
    const mixLatencySec = recordedControllerTakeState.takeMixLatencySeconds ?? getMixLatencySeconds();
    const delay = (context.baseLatency || 0) + (context.outputLatency || 0) + mixLatencySec;
    return captureEventPositionAt({ audioTime: audioTime - delay });
}
