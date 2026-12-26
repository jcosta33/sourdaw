import { createHandler } from '#/utils/createHandler';
import { matchesJsonFingerprint } from '#/utils/jsonSemanticEquality';

import { adjustmentLayerStore } from '../../stores/adjustmentLayer';
import { restoreAdjustmentLayerMutation } from '../../useCases/adjustmentLayer/restoreAdjustmentLayerMutation';

import { isRestoreAdjustmentLayerMutationPayload } from './isAdjustmentLayerSessionEntry';

const ADJUSTMENT_LAYER_CONFLICT_REASON = 'Adjustment-layer state changed after this action was committed';

export const handleRestoreAdjustmentLayerMutation = createHandler<'restoreAdjustmentLayerMutation'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedLayersFingerprint.length > 0,
    validate: (action) =>
        matchesJsonFingerprint(adjustmentLayerStore.value?.layers ?? [], action.payload.expectedLayersFingerprint),
    execute: (action) => {
        const beforeLayers = adjustmentLayerStore.value?.layers ?? [];
        if (!matchesJsonFingerprint(beforeLayers, action.payload.expectedLayersFingerprint)) {
            return { status: 'conflict', reason: ADJUSTMENT_LAYER_CONFLICT_REASON };
        }
        restoreAdjustmentLayerMutation(action.payload);
        return { status: 'written' };
    },
    describe: () => ({ label: 'Restore Adjustment Layer Mutation' }),
    validateSessionActionArguments: isRestoreAdjustmentLayerMutationPayload,
    undoable: false,
});
