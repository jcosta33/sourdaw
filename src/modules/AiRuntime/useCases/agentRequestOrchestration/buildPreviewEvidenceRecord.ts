import { type AgentRun, type AgentRunPlan } from '../../models/AgentRun';
import { type prepareMetricGoalPreview } from '../prepareMetricGoalPreview';

export type PreviewReceipts = Awaited<ReturnType<typeof prepareMetricGoalPreview>>['receipts'];

type PreviewEvidenceInput = {
    liveRun: AgentRun;
    plan: AgentRunPlan;
    revision: string;
    metricGoalState: string | null | undefined;
    receipts: PreviewReceipts;
};

export function buildPreviewEvidenceRecord(input: PreviewEvidenceInput) {
    const { liveRun, plan, receipts } = input;
    const priorReceipts = plan.applicationToolReceipts ?? [];
    return {
        runId: liveRun.runId,
        summary: plan.summary,
        commandIds: plan.commandIds,
        serializedBatchIdentity: plan.serializedBatchIdentity,
        revision: input.revision,
        scope: liveRun.scope,
        grants: liveRun.grants,
        budgets: liveRun.budgets,
        plan: {
            ...plan,
            metricGoalState: input.metricGoalState ?? undefined,
            applicationToolReceipts: [...priorReceipts, ...receipts],
        },
    };
}
