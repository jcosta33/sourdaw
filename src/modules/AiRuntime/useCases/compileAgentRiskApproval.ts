import { collaborationStore } from '#/modules/Collaboration/stores';
import {
    commandBatchPreflightPort,
    getVersionedCommandBatchDivergenceTargetIds,
    getAgentActionRiskPolicy,
    parseVersionedCommandBatchEnvelope,
} from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { resolveAgentDomainPreviewSupport } from './agentDomainPreview/resolveAgentDomainPreviewSupport';
import { evaluateMetricGoalAdmission } from './evaluateMetricGoalAdmission';
import { getExactAgentActionHash } from './getExactAgentActionHash';
import { metricGoalStateCodec } from './metricGoalStateCodec';

// Thrown when the active project no longer matches the batch's project, which
// is the project-changed event class, not an execution failure: the revalidator
// classifies it as a stale proposal rather than a rejection.
export const COMMAND_BATCH_PROJECT_IDENTITY_STALE_REASON = 'The command batch project identity is stale.';

type PendingCommandBatch = {
    serialized: string;
    authority: Parameters<typeof parseVersionedCommandBatchEnvelope>[1];
};

type CompileAgentRiskApprovalInput = {
    commandBatch: PendingCommandBatch;
    requireExplicitApproval?: boolean;
    metricGoalState?: string | null;
    signals?: Parameters<typeof getAgentActionRiskPolicy>[0]['signals'];
};

function getLocalActorId(): string {
    return collaborationStore.value?.localPeerId ?? 'standalone';
}

type AdmittedRiskPolicy = Exclude<ReturnType<typeof getAgentActionRiskPolicy>, { decision: 'reject' }>;

function escalatePolicyForMetricGoals(
    policy: AdmittedRiskPolicy,
    metricGoalState: string | null | undefined,
    commandBatch: PendingCommandBatch
): AdmittedRiskPolicy {
    const decodedState = metricGoalStateCodec(metricGoalState);
    if (typeof metricGoalState === 'string' && metricGoalState.length > 0 && decodedState === null) {
        return {
            ...policy,
            decision: 'confirm',
            reasons: [...policy.reasons, 'The persisted metric goal verification record is unreadable.'],
        };
    }
    const metricAdmission = evaluateMetricGoalAdmission({
        state: decodedState,
        commandBatch,
    });
    if (metricAdmission.status === 'blocked') {
        return {
            ...policy,
            decision: 'confirm',
            reasons: [...policy.reasons, metricAdmission.reason ?? 'Metric goal verification is required.'],
        };
    }
    return policy;
}

export function compileAgentRiskApproval(input: CompileAgentRiskApprovalInput) {
    const parsed = parseVersionedCommandBatchEnvelope(input.commandBatch.serialized, input.commandBatch.authority);
    if (parsed.status === 'invalid') {
        throw new Error(parsed.reason);
    }
    const envelope = parsed.envelope;
    // The divergence targets already exclude ids the batch itself creates; a target some
    // command assigns while an earlier command references it stays fingerprinted, because
    // that reference is to a pre-existing object, not to the creation.
    const targetIds = [
        ...new Set([...getVersionedCommandBatchDivergenceTargetIds(envelope), ...envelope.scope.protectedTargetIds]),
    ];
    const preflight = commandBatchPreflightPort.capture({ assetReferences: [], targetIds });
    if (preflight.projectId !== envelope.projectId) {
        throw new Error(COMMAND_BATCH_PROJECT_IDENTITY_STALE_REASON);
    }
    const consequences = {
        audioUpload: envelope.grants.audioUpload,
        fileAccess: envelope.grants.file,
        maxImportedAssets: envelope.budgets.maxImportedAssets,
        maxRenderJobs: envelope.budgets.maxRenderJobs,
        remoteGeneration: envelope.grants.remoteGeneration,
    };
    // Derived from the envelope rather than taken from the caller, because the
    // revalidator recompiles this approval from the batch alone and compares
    // the whole policy: a signal only the compiling caller knows would make
    // every escalated proposal fail its own confirmation.
    const unsupportedPreviewDomains = resolveAgentDomainPreviewSupport(
        envelope.commands.map((command) => ({ type: command.operation, payload: command.arguments }) as AppAction)
    ).flatMap((support) => (support.status === 'unsupported' ? [support.domain] : []));
    const unexpectedlyBroad =
        input.signals?.unexpectedlyBroad === true ||
        envelope.commands.length > 1 ||
        envelope.budgets.maxAffectedTracks > 1 ||
        envelope.budgets.maxAffectedClips > 1;
    const registryPolicy = getAgentActionRiskPolicy({
        authorityEffects: {
            master: envelope.grants.master,
            routing: envelope.grants.routing,
            tempo: envelope.grants.tempo,
        },
        consequences,
        operationTypes: envelope.commands.map((command) => command.operation),
        signals: { ...input.signals, unexpectedlyBroad, unsupportedPreviewDomains },
    });
    if (registryPolicy.decision === 'reject') {
        throw new Error(registryPolicy.reasons.join(' '));
    }
    let policy = registryPolicy;
    if (registryPolicy.decision === 'allow' && input.requireExplicitApproval !== false) {
        policy = {
            ...registryPolicy,
            decision: 'confirm',
            reasons: [...registryPolicy.reasons, 'The planning workflow requires explicit confirmation.'],
        };
    }
    policy = escalatePolicyForMetricGoals(policy, input.metricGoalState, input.commandBatch);
    // Optional only for decoding legacy approval snapshots; omission never authorizes a fresh write.
    const metricFields: { metricGoalState?: string | null } = { metricGoalState: input.metricGoalState ?? null };
    // Recorded so revalidation recompiles with the input this compilation used: the decision alone cannot
    // say it, since metric admission escalates an allow batch to confirm without any explicit request.
    const explicitFields: { explicitApprovalRequired: boolean } = {
        explicitApprovalRequired: input.requireExplicitApproval !== false,
    };
    return {
        ...metricFields,
        ...explicitFields,
        schemaVersion: 1 as const,
        actionHashes: envelope.commands.map((command) =>
            getExactAgentActionHash({ operation: command.operation, arguments: command.arguments })
        ),
        sourceRevision: envelope.baseRevision,
        targetFingerprints: structuredClone(preflight.targetFingerprints),
        advertisedTargetFingerprints: structuredClone(preflight.advertisedTargetFingerprints ?? {}),
        consequences,
        localActorId: getLocalActorId(),
        policy,
    };
}
