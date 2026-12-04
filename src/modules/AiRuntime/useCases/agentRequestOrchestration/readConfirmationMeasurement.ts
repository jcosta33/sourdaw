import { type measureAdoptedRecipeProposal } from './measureAdoptedRecipeProposal';

type ConfirmedExecution = Extract<
    Parameters<typeof measureAdoptedRecipeProposal>[0]['compiled'],
    { requiresConfirmation: true }
>;

/** The approval, metric goal and preview receipts a confirmation card carries: the measured preview's when there is one, otherwise the compiled batch's. */
export function readConfirmationMeasurement(
    measurement: Awaited<ReturnType<typeof measureAdoptedRecipeProposal>> | null,
    compiled: ConfirmedExecution
) {
    if (measurement?.status !== 'measured') {
        return {
            agentApproval: compiled.agentApproval,
            metricGoalState: compiled.metricGoalState,
            previewReceipts: undefined,
        };
    }
    return {
        agentApproval: measurement.agentApproval ?? compiled.agentApproval,
        metricGoalState: measurement.metricGoalState,
        previewReceipts: measurement.receipts,
    };
}
