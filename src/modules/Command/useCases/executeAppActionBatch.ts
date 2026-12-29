import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { type AppAction } from '#/utils/handlerContract';

import { beginPendingHistoryActions } from '../stores/pendingHistoryActionsStore';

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
            const pendingHistoryActions: AppAction[] = [];
            for (const { action, description } of prepared.preparedActions) {
                if (description === null) {
                    continue;
                }
                pendingHistoryActions.push(action);
                if (description.inverseAction) {
                    pendingHistoryActions.push(description.inverseAction);
                }
                if (description.redoAction) {
                    pendingHistoryActions.push(description.redoAction);
                }
            }
            const releasePendingHistoryActions = beginPendingHistoryActions(pendingHistoryActions);
            try {
                return await executePreparedAppActionBatch({
                    preparedActions: prepared.preparedActions,
                    batchValidation: prepared.batchValidation,
                    productionBriefAdmission: prepared.productionBriefAdmission,
                    options,
                    batchLogger,
                });
            } finally {
                releasePendingHistoryActions();
                prepared.describedActions.releaseAll();
            }
        }
);
