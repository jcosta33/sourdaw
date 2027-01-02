import { logger } from '#/infra/logger/appLogger';

import { isCrumbsPersistedParamId } from '../models/CrumbsParameterMap';
import { isCrumbsNativeAvailable } from '../repositories/crumbsBridge/isCrumbsNativeAvailable';
import { setCrumbsParam } from '../repositories/crumbsBridge/setCrumbsParam';
import { isCrumbsParamPreviewing } from '../stores/crumbsStore';

type WriteNativeCrumbsParamInput = {
    deviceId: string;
    paramId: string;
    value: number;
};

/**
 * Forward a Crumbs parameter write to the native sampler instance when a
 * native session is available and the control is not mid-preview.
 */
export function writeNativeCrumbsParam({ deviceId, paramId, value }: WriteNativeCrumbsParamInput): void {
    if (!isCrumbsNativeAvailable() || !isCrumbsPersistedParamId(paramId)) {
        return;
    }
    if (isCrumbsParamPreviewing(deviceId, paramId)) {
        return;
    }
    void setCrumbsParam(deviceId, paramId, value).catch((error: unknown) => {
        logger.warn(`[Crumbs] Failed to write native parameter "${paramId}" for ${deviceId}:`, error);
    });
}
