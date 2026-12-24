import { trackStore } from '#/modules/Arrangement/stores';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { DEFAULT_PATCH } from '../../models/GlutenPatch';
import { setGlutenParam } from '../../stores/glutenStore';

import { createFlushHandlers } from './createFlushHandlers';
import { bridgeDeps, livePreviews, paramBatcher } from './helpers';

const { previewParam } = createFlushHandlers(bridgeDeps);

/**
 * Put panel and engine back on the saved second-stage amount when a previewed drag ends without a write.
 *
 * The engine is told at once rather than on the next frame, which a hidden tab never gets. A write made since
 * the preview, such as Nothing in the menu, stands: the project may not hold it yet, so nothing is read back.
 */
export function cancelGlutenStageTwoAmountPreview(deviceId: string): void {
    const compositeKey = `${deviceId}:${GLUTEN_PARAM_IDS.blendAmount}`;
    if (!livePreviews.delete(compositeKey)) {
        return;
    }
    paramBatcher.cancel(compositeKey);

    const target = bridgeDeps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    const devices = trackStore.value?.tracks.flatMap((track) => track.devices) ?? [];
    const device = devices.find((candidate) => candidate.id === deviceId);
    const savedAmount = device?.parameterValues[GLUTEN_PARAM_IDS.blendAmount] ?? DEFAULT_PATCH.blendAmount;

    setGlutenParam(deviceId, GLUTEN_PARAM_IDS.blendAmount, savedAmount);
    previewParam(compositeKey, { deviceId, key: GLUTEN_PARAM_IDS.blendAmount, value: savedAmount });
}
