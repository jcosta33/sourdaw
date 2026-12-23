import { createHandler } from '#/utils/createHandler';

import { restoreAdjustmentLayerMutation } from '../../useCases/adjustmentLayer/restoreAdjustmentLayerMutation';

import { isRestoreAdjustmentLayerMutationPayload } from './isAdjustmentLayerSessionEntry';

export const handleRestoreAdjustmentLayerMutation = createHandler<'restoreAdjustmentLayerMutation'>({
    execute: (action) => {
        restoreAdjustmentLayerMutation(action.payload);
    },
    describe: () => ({ label: 'Restore Adjustment Layer Mutation' }),
    validateSessionActionArguments: isRestoreAdjustmentLayerMutationPayload,
    undoable: false,
});
