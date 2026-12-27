import { logger } from '#/infra/logger/appLogger';

import { detectSmartLoopPoints } from '../repositories/crumbsBridge/detectSmartLoopPoints';
import { crumbsSampleProjectAccess } from '../stores/crumbsSampleProjectAccess';
import { crumbsStore, setLoopParams } from '../stores/crumbsStore';
import { readLatestCrumbsSampleLoadSequence } from '../stores/sampleLoadGate';

import { setCrumbsParamImmediate } from './crumbsParamBridge/setCrumbsParamImmediate';

function captureSampleAuthority(instanceId: string) {
    const state = crumbsStore.value?.[instanceId];
    const captureOwner = crumbsSampleProjectAccess.current;
    if (!state?.activeSample || state.isLoading || !captureOwner) {
        return null;
    }
    const owner = captureOwner(instanceId);
    if (owner === null) {
        return null;
    }
    const sample = state.activeSample;
    const loadSequence = readLatestCrumbsSampleLoadSequence(instanceId);

    function isCurrent(): boolean {
        const current = crumbsStore.value?.[instanceId];
        const currentOwnerAccess = crumbsSampleProjectAccess.current;
        if (!currentOwnerAccess || currentOwnerAccess !== captureOwner) {
            return false;
        }

        return (
            currentOwnerAccess(instanceId) === owner &&
            current?.activeSample === sample &&
            !current.isLoading &&
            readLatestCrumbsSampleLoadSequence(instanceId) === loadSequence
        );
    }
    return { sample, isCurrent };
}

export async function detectAndApplyLoopPoints(instanceId: string): Promise<void> {
    const authority = captureSampleAuthority(instanceId);
    if (!authority) {
        return;
    }
    const { sample, isCurrent } = authority;

    try {
        const result = await detectSmartLoopPoints(instanceId, sample.sampleId);
        if (
            !result ||
            !isCurrent() ||
            result.endFrame > sample.frameCount ||
            result.crossfadeLength > sample.frameCount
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
