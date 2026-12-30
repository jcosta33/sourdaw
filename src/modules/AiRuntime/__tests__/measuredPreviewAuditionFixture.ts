import { agentMeasurementArtifactStore } from '#/modules/AudioRendering/stores';
import { retainAgentAuditionPair } from '#/modules/AudioRendering/useCases';
import { digest } from '#/utils/canonicalDigest';

import { agentRunStore } from '../stores/agentRunStore';
import { getPendingActionConfirmation, pendingActionConfirmationStore } from '../stores/pendingActionConfirmationStore';
import { agentRunLifecycle } from '../useCases/agentRunLifecycle';
import { measureAuditionLoudness } from '../useCases/measureAuditionLoudness';
import { metricGoalStateCodec } from '../useCases/metricGoalStateCodec';
import { resolveMeasuredPreviewAudition } from '../useCases/resolveMeasuredPreviewAudition';

export function keepAsExcerpt(input: { confirmationId: string; targetId: string }, seconds: number): void {
    const whole = resolveMeasuredPreviewAudition(input);
    if (whole.status !== 'available') {
        throw new Error(whole.reason);
    }
    const kept = agentMeasurementArtifactStore.value?.artifacts ?? [];
    const render = (buffer: AudioBuffer) => {
        const artifact = kept.find((candidate) => candidate.buffer === buffer);
        if (artifact === undefined) {
            throw new Error('The resolved buffer is not a kept artifact.');
        }
        return { contentAddress: artifact.contentAddress, buffer };
    };
    const bytes = 2 * seconds * 48_000 * 2 * Float32Array.BYTES_PER_ELEMENT;
    retainAgentAuditionPair({
        candidates: [{ baseline: render(whole.baseline.buffer), preview: render(whole.preview.buffer) }],
        sourceRevision: whole.revision,
        pairsSharing: (256 * 1024 * 1024) / bytes,
        readLoudness: measureAuditionLoudness,
    });
}

export function rewriteAuditionRange(
    input: { confirmationId: string },
    range: { startBeat: number; endBeat: number; sectionId: string | null },
    changeReceipt: boolean
): void {
    const confirmation = getPendingActionConfirmation(input.confirmationId);
    const goals = metricGoalStateCodec(confirmation?.approvalSnapshot.metricGoalState);
    const run = confirmation === null ? null : agentRunLifecycle.get(confirmation.runId);
    if (confirmation === null || goals === null || run?.plan === null || run?.plan === undefined) {
        throw new Error('Missing genuinely admitted measurement.');
    }
    const plan = run.plan;
    if (plan.applicationToolReceipts === undefined) {
        throw new Error('Missing admitted measurement receipts.');
    }
    const receipts = plan.applicationToolReceipts.map((receipt) => {
        if (!changeReceipt || receipt.toolName !== 'analysis.measure') {
            return receipt;
        }
        if (typeof receipt.data !== 'object' || receipt.data === null || Array.isArray(receipt.data)) {
            throw new Error('Expected an actual preview receipt payload.');
        }
        return { ...receipt, data: { ...receipt.data, range } };
    });
    const proofRanges = new Set(goals.proofs.map((proof) => JSON.stringify(proof.preview.range)));
    const authorities = goals.authorities.map((authority) => ({
        ...authority,
        goals: authority.goals.map((goal) =>
            goal.range !== null && proofRanges.has(JSON.stringify(goal.range)) ? { ...goal, range } : goal
        ),
    }));
    const updated = {
        ...goals,
        authorities,
        proofs: goals.proofs.map((proof) => {
            const receipt = receipts.find((entry) => entry.callId === proof.preview.provenance?.callId);
            if (receipt === undefined) {
                throw new Error('Missing canonical receipt for the admitted proof.');
            }
            return { ...proof, preview: { ...proof.preview, range }, receiptDigest: digest(receipt) };
        }),
    };
    const serialized = JSON.stringify(updated);
    agentRunStore.update((state) => {
        if (state === null) {
            throw new Error('Missing admitted run store.');
        }
        return {
            ...state,
            runs: state.runs.map((entry) => {
                if (entry.runId !== run.runId) {
                    return entry;
                }
                return {
                    ...entry,
                    plan: { ...plan, applicationToolReceipts: receipts, metricGoalState: serialized },
                };
            }),
        };
    });
    pendingActionConfirmationStore.update((state) => {
        if (state === null) {
            throw new Error('Missing admitted confirmation store.');
        }
        return {
            ...state,
            confirmations: state.confirmations.map((entry) => {
                if (entry.id !== confirmation.id) {
                    return entry;
                }
                if (entry.approvalSnapshot.agentApproval === undefined) {
                    throw new Error('Missing admitted agent approval.');
                }
                return {
                    ...entry,
                    approvalSnapshot: {
                        ...entry.approvalSnapshot,
                        metricGoalState: serialized,
                        agentApproval: {
                            ...entry.approvalSnapshot.agentApproval,
                            metricGoalState: serialized,
                        },
                    },
                };
            }),
        };
    });
}

export function previewPlanFor(prompt: string, targetIds: readonly string[]) {
    return {
        semantic: { classification: 'simple', uncertainty: [] },
        objective: prompt,
        constraints: [],
        scope: { targetIds: [...targetIds], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
        capabilityIds: [],
        assetIds: [],
        alternatives: [],
        validationStrategy: [],
        stoppingConditions: [],
    };
}
