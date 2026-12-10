import { inject } from '#/infra/di/inject';

import { startLoopStationCapture as capture } from '../../repositories/audioRecorder/startLoopStationCapture';

import { AudioEngineToken } from '../engineAccess/audioEngineToken';

type StartCapture = (input: Parameters<typeof capture>[0]) => ReturnType<typeof capture>;

/** Start a slot-owned loop capture without changing the arrangement recorder. */
export const startLoopStationCapture: StartCapture = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        function startLoopStationCapture(input: Parameters<StartCapture>[0]): ReturnType<StartCapture> {
            if (!input.slotId || !input.trackId) {
                throw new Error('A Loop Station capture needs a slot and its audio track.');
            }
            return capture(input, audioEngine);
        }
);
