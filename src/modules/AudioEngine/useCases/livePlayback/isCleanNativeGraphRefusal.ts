import { type AudioGraphApplyResult } from '../../models/AudioGraphBackend';

import { type RefusedResult } from './nativeLoopTransportTypes';

export function isCleanRefusal(result: AudioGraphApplyResult): result is RefusedResult {
    return result.application === 'not-applied' && !result.admissionUnknown;
}
