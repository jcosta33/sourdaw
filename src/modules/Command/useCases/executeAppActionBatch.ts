import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { type AppAction } from '#/utils/handlerContract';

import {
    type ExecuteAppActionBatch,
    type ExecuteAppActionBatchOptions,
    type ExecuteAppActionBatchResult,
} from './executeAppActionBatch/contract';
import { executePreparedAppActionBatch } from './executeAppActionBatch/execution';
import { prepareAppActionBatch } from './executeAppActionBatch/preparation';

export type { PendingPostCommitEffect } from './executeAppActionBatch/contract';

export const executeAppActionBatch: ExecuteAppActionBatch = inject({ logger })(
    ({ logger: batchLogger }) =>
        async function executeAppActionBatch(
            actions: readonly AppAction[],
            options?: ExecuteAppActionBatchOptions
        ): Promise<ExecuteAppActionBatchResult> {
            const prepared = await prepareAppActionBatch({ actions, options });
            if (prepared.kind === 'result') {
                return prepared.result;
            }
            try {
                return await executePreparedAppActionBatch({
                    preparedActions: prepared.preparedActions,
                    describedActions: prepared.describedActions,
                    batchValidation: prepared.batchValidation,
                    productionBriefAdmission: prepared.productionBriefAdmission,
                    options,
                    batchLogger,
                });
            } finally {
                prepared.describedActions.releaseUnattempted();
            }
        }
);
