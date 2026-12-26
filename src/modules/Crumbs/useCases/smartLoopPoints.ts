import { logger } from '#/infra/logger/appLogger';

import { detectSmartLoopPoints } from '../repositories/crumbsBridge/detectSmartLoopPoints';
import { crumbsSampleProjectAccess } from '../stores/crumbsSampleProjectAccess';
import { crumbsStore, setLoopParams } from '../stores/crumbsStore';
import { readLatestCrumbsSampleLoadSequence } from '../stores/sampleLoadGate';

import { setCrumbsParamImmediate } from './crumbsParamBridge/setCrumbsParamImmediate';

export async function detectAndApplyLoopPoints(instanceId: string): Promise<void> {
    const state = crumbsStore.value?.[instanceId];
    const captureOwner = crumbsSampleProjectAccess.current;
    if (!state?.activeSample || state.isLoading || !captureOwner) {
        return;
    }
    const owner = captureOwner(instanceId);
    if (owner === null) {
        return;
    }
    const sample = state.activeSample;
    const loadSequence = readLatestCrumbsSampleLoadSequence(instanceId);

    try {
        const result = await detectSmartLoopPoints(instanceId, sample.sampleId);
        const current = crumbsStore.value?.[instanceId];
        if (
            !result ||
            crumbsSampleProjectAccess.current !== captureOwner ||
            captureOwner(instanceId) !== owner ||
            current?.activeSample !== sample ||
            current.isLoading ||
            readLatestCrumbsSampleLoadSequence(instanceId) !== loadSequence ||
            result.endFrame > sample.frameCount
        ) {
            return;
        }

        setLoopParams(instanceId, 'forward', result.startFrame, result.endFrame);
        setCrumbsParamImmediate(instanceId, 'loopMode', 1);
        setCrumbsParamImmediate(instanceId, 'loopStart', result.startFrame);
        setCrumbsParamImmediate(instanceId, 'loopEnd', result.endFrame);
        setCrumbsParamImmediate(instanceId, 'loopCrossfade', result.crossfadeLength);
    } catch (error) {
        logger.warn('Loop point detection failed:', error);
    }
}
