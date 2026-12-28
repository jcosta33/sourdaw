import { logger } from '#/infra/logger/appLogger';
import { settlePendingProjectWritesAndCaptureRevision } from '#/modules/CrdtDocument/useCases';

import { type RunnableAiBackend } from '../../models/LlmOrchestrationTypes';
import { type ModelProviderName } from '../../models/ModelProviderProtocol';
import { getCloudProviderInfo } from '../../repositories/cloudLlm/getCloudProviderInfo';
import { getActiveModelId } from '../../repositories/webLlm/getActiveModelId';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentRunWorkLease } from '../agentRunWorkLease';

import { type PromptChatRequestInput, type PromptRequestAdmissionResult } from './promptChatRequestContracts';
import { settleAgentRunWorkLeaseSafely } from './settleAgentRunWorkLeaseSafely';

type PlanningIdentity = {
    providerPlanning: boolean;
    receiptIdentity: string;
    workId: string;
    ownerKind: 'analysis' | 'provider';
    cleanupOwner: string;
};

function getBackendModelId(backend: RunnableAiBackend): string {
    if (backend === 'cloud') {
        const providerInfo = getCloudProviderInfo();
        if (providerInfo === null) {
            return 'cloud';
        }
        return providerInfo.model;
    }
    return getActiveModelId();
}

function getModelProviderName(backend: RunnableAiBackend): ModelProviderName {
    if (backend === 'webllm') {
        return backend;
    }
    const providerInfo = getCloudProviderInfo();
    if (providerInfo === null) {
        return 'openai-compatible';
    }
    return providerInfo.provider;
}

function getSelectedRouteId(input: PromptChatRequestInput): string | undefined {
    if (input.backend === 'none') {
        return undefined;
    }
    return `${input.backend}:${getModelProviderName(input.backend)}:${getBackendModelId(input.backend)}`;
}

function getPlanningIdentity(input: PromptChatRequestInput, runId: string): PlanningIdentity {
    if (input.backend === 'none') {
        return {
            providerPlanning: false,
            receiptIdentity: `local-planning:${runId}`,
            workId: 'local-planning',
            ownerKind: 'analysis',
            cleanupOwner: 'prompt-planner',
        };
    }
    return {
        providerPlanning: true,
        receiptIdentity: `provider:${input.backend}:${runId}`,
        workId: 'provider-planning',
        ownerKind: 'provider',
        cleanupOwner: 'provider-adapter',
    };
}

function getPlanningWorkKind(providerPlanning: boolean): string {
    if (providerPlanning) {
        return 'provider';
    }
    return 'local planning';
}

function getResumedSettlementFailureMessage(providerPlanning: boolean): string {
    if (providerPlanning) {
        return 'Resumed provider work lease settlement failed';
    }
    return 'Resumed local planning work lease settlement failed';
}

export function admitPromptChatRequest(input: PromptChatRequestInput): PromptRequestAdmissionResult {
    const runId = `agent-run-${crypto.randomUUID()}`;
    const created = agentRunLifecycle.create({
        runId,
        request: input.userText,
        mode: input.interactionMode,
        createdRevision: settlePendingProjectWritesAndCaptureRevision(),
        requestedRoute: input.requestedRoute,
        selectedRouteId: getSelectedRouteId(input),
        scope: input.options?.scope,
        grants: input.options?.grants,
        budgets: input.options?.budgets,
        resume: input.options?.resume,
    });
    if (created.status === 'hard-limit-reached') {
        return { status: 'hard-limit-reached', reason: created.reason };
    }
    agentRunLifecycle.transitionPhase({ runId, phase: 'planning' });
    const planningIdentity = getPlanningIdentity(input, runId);
    const planningLeaseResult = agentRunWorkLease.claim({
        runId,
        workId: planningIdentity.workId,
        ownerKind: planningIdentity.ownerKind,
        cleanupOwner: planningIdentity.cleanupOwner,
        idempotencyKey: planningIdentity.receiptIdentity,
        receiptIdentity: planningIdentity.receiptIdentity,
        idempotent: false,
        retriable: true,
    });
    if (planningLeaseResult.status !== 'claimed') {
        throw new Error(
            `Agent ${getPlanningWorkKind(planningIdentity.providerPlanning)} work could not be claimed: ${planningLeaseResult.status}`
        );
    }
    try {
        input.options?.onResumedRunAdmitted?.(runId);
    } catch (error) {
        settleAgentRunWorkLeaseSafely({
            lease: planningLeaseResult.lease,
            terminalState: 'failed',
            evidence: 'none',
            settle: agentRunWorkLease.settle,
            reportFailure: (settlementError) =>
                logger.error(
                    new Error(getResumedSettlementFailureMessage(planningIdentity.providerPlanning), {
                        cause: settlementError,
                    })
                ),
        });
        try {
            agentRunLifecycle.transitionPhase({ runId, phase: 'failed' });
        } catch (lifecycleError) {
            logger.error(new Error('Resumed agent run lifecycle persistence failed', { cause: lifecycleError }));
        }
        throw error;
    }
    return {
        status: 'admitted',
        admission: {
            runId,
            planningReceiptIdentity: planningIdentity.receiptIdentity,
            planningLease: planningLeaseResult.lease,
            providerPlanning: planningIdentity.providerPlanning,
        },
    };
}
