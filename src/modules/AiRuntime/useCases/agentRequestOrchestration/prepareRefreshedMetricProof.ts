import { type PendingAppActionConfirmation } from '../../stores/pendingActionConfirmationStore';
import { type getProjectContext } from '../getProjectContext';
import { type metricGoalStateCodec } from '../metricGoalStateCodec';
import { prepareMetricGoalPreview } from '../prepareMetricGoalPreview';

import { watchVibeBatchRePreview } from './watchVibeBatchRePreview';

type PreparedMetricProof = {
    confirmation: PendingAppActionConfirmation;
    refreshed: { commandBatch: NonNullable<PendingAppActionConfirmation['approvalSnapshot']['commandBatch']> };
};

function failureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export async function prepareRefreshedMetricProof(
    prepared: PreparedMetricProof,
    goalState: NonNullable<ReturnType<typeof metricGoalStateCodec>>,
    context: ReturnType<typeof getProjectContext>
): Promise<
    | { status: 'rejected'; reason: string }
    | { status: 'measured'; proof: Awaited<ReturnType<typeof prepareMetricGoalPreview>> }
> {
    const { confirmation, refreshed } = prepared;
    const watch = watchVibeBatchRePreview(confirmation, context);
    try {
        const proof = await prepareMetricGoalPreview({
            state: goalState,
            commandBatch: refreshed.commandBatch,
            context,
            prompt: confirmation.prompt,
            runId: confirmation.runId,
            onBegin: watch.onBegin,
            onProgress: watch.onProgress,
        });
        return { status: 'measured', proof };
    } catch (error) {
        return { status: 'rejected', reason: failureReason(error) };
    } finally {
        await watch.settle();
    }
}
