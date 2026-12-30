import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';

import { glutenPreviewLedger } from './glutenParamPreviewLedger';

/**
 * Put panel and engine back on the saved second-stage amount when a previewed drag ends without a write.
 *
 * The preview ledger cancels the pending frame and restores project truth at once, unless a newer preview or
 * commit still owns the amount.
 */
export function cancelGlutenStageTwoAmountPreview(deviceId: string): void {
    glutenPreviewLedger.abandonGesture(deviceId, GLUTEN_PARAM_IDS.blendAmount);
}
