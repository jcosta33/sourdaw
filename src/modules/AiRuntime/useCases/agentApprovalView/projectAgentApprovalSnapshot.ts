import { trackStore } from '#/modules/Arrangement/stores';

import {
    type PendingAppActionConfirmation,
    getPendingActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { diffProposalCommands } from '../../transformers/diffProposalCommands';
import { proposalCommandShape } from '../proposalShape/proposalCommandShape';
import { readConfirmationAdoptedRecipes } from '../readConfirmationAdoptedRecipes';
import { describeRecipeValueSource } from '../vibeRun/describeRecipeValueSource';

import {
    type ApprovalDestructiveChange,
    type ApprovalIntentGroup,
    type ApprovalMeasuredFigure,
    type ApprovalMeasuredPreview,
    type ApprovalMeasuredTarget,
    type ApprovalPreviousProposalDiff,
    type ApprovalRecipe,
    type ApprovalSnapshot,
    type MeasuredEntry,
    type MeasuredTarget,
    type SemanticDestructiveChange,
    type SemanticDiff,
    type SemanticIntentGroup,
} from './contracts';

const NO_SEMANTIC_PREVIEW_REASON = 'No semantic preview is available for this proposal.';

function toApprovalDestructiveChange(change: SemanticDestructiveChange): ApprovalDestructiveChange {
    return {
        classification: change.classification,
        consequence: change.consequence,
        recovery: change.recovery,
        objectIds: change.objectIds,
    };
}

function toApprovalIntentGroup(group: SemanticIntentGroup): ApprovalIntentGroup {
    return {
        id: group.id,
        summary: group.summary,
        commandIds: group.commandIds,
        affectedTrackIds: group.affectedTrackIds,
        affectedTimeRanges: group.affectedTimeRanges,
        estimatedAudioImpact: group.estimatedAudioImpact,
        warnings: group.warnings,
        dependsOnGroupIds: group.dependsOnGroupIds,
        destructiveChanges: group.destructiveChanges.map(toApprovalDestructiveChange),
    };
}

/** What the diff says about the batch, or an explicit absence when nothing previewed it. */
function projectSemanticDiff(semanticDiff: SemanticDiff | undefined) {
    if (!semanticDiff) {
        return {
            intentGroups: [],
            destructiveChanges: [],
            audioImpact: { level: 'none' as const, summary: NO_SEMANTIC_PREVIEW_REASON },
            warnings: [],
            partialAcceptance: { available: false, reason: NO_SEMANTIC_PREVIEW_REASON },
        };
    }
    return {
        intentGroups: semanticDiff.intentGroups.map(toApprovalIntentGroup),
        destructiveChanges: semanticDiff.destructiveChanges.map((change) => ({
            ...toApprovalDestructiveChange(change),
            groupId: change.groupId,
        })),
        audioImpact: semanticDiff.estimatedAudioImpact,
        warnings: semanticDiff.warnings,
        partialAcceptance: semanticDiff.partialAcceptance,
    };
}

function projectRecipes(adoptedRecipes: ApprovalSnapshot['adoptedRecipes']): ApprovalRecipe[] {
    const tracks = trackStore.value?.tracks ?? [];
    return (adoptedRecipes ?? []).map((recipe) => ({
        ...recipe,
        targetName: tracks.find((track) => track.id === recipe.targetId)?.name ?? null,
        valueSourceLabel: describeRecipeValueSource(recipe),
    }));
}

function measuredFigure(entry: MeasuredEntry | undefined): ApprovalMeasuredFigure {
    if (entry?.status !== 'measured' || typeof entry.value !== 'number') {
        return null;
    }
    return { value: entry.value, unit: entry.unit };
}

function projectMeasuredTarget(
    target: MeasuredTarget,
    tracks: readonly { id: string; name: string }[]
): ApprovalMeasuredTarget {
    const metrics = Object.entries(target.deltas).flatMap(([metricId, delta]) => {
        if (delta === undefined) {
            return [];
        }
        return [
            {
                metricId,
                baseline: measuredFigure(target.baseline[metricId]),
                preview: measuredFigure(target.preview[metricId]),
                delta: delta.status === 'compared' ? { value: delta.delta, unit: delta.unit } : null,
                incomparableReason: delta.status === 'incomparable' ? delta.reason : null,
            },
        ];
    });
    return {
        targetId: target.targetId,
        targetKind: target.targetKind,
        targetName: tracks.find((track) => track.id === target.targetId)?.name ?? null,
        metrics,
    };
}

/** The figures of a preview measured at the revision this confirmation's batch is anchored to; none otherwise. */
function projectMeasuredPreview(
    measuredPreview: ApprovalSnapshot['measuredPreview'],
    projectRevision: string
): ApprovalMeasuredPreview | null {
    if (measuredPreview === undefined || measuredPreview.revision !== projectRevision) {
        return null;
    }
    const tracks = trackStore.value?.tracks ?? [];
    return {
        scope: measuredPreview.scope,
        range: measuredPreview.range,
        targets: measuredPreview.targets.map((target) => projectMeasuredTarget(target, tracks)),
    };
}

/**
 * What this proposal changes against the one it replaced, while the store still holds that one.
 * Each side is read from its own approval snapshot, so the diff compares the two batches exactly as
 * each was put to the user.
 */
function projectPreviousProposalDiff(
    confirmation: PendingAppActionConfirmation
): ApprovalPreviousProposalDiff | null {
    if (confirmation.supersedes === null) {
        return null;
    }
    const previous = getPendingActionConfirmation(confirmation.supersedes);
    if (previous === null) {
        return null;
    }
    return {
        previousConfirmationId: previous.id,
        ...diffProposalCommands(
            previous.approvalSnapshot,
            confirmation.approvalSnapshot,
            proposalCommandShape.identity
        ),
    };
}

function projectRisk(agentApproval: ApprovalSnapshot['agentApproval']): {
    level: NonNullable<ApprovalSnapshot['agentApproval']>['policy']['risk'];
    decision: NonNullable<ApprovalSnapshot['agentApproval']>['policy']['decision'];
    reasons: readonly string[];
    requiredTrustMode: NonNullable<ApprovalSnapshot['agentApproval']>['policy']['requiredTrustMode'];
} | null {
    if (!agentApproval) {
        return null;
    }
    return {
        level: agentApproval.policy.risk,
        decision: agentApproval.policy.decision,
        reasons: agentApproval.policy.reasons,
        requiredTrustMode: agentApproval.policy.requiredTrustMode,
    };
}

/**
 * What the approval view adds to a confirmation: the per-command diff against the proposal it
 * replaced, the risk binding, the adopted recipes, the measured preview and the semantic diff.
 */
export function projectAgentApprovalSnapshot(confirmation: PendingAppActionConfirmation) {
    const { agentApproval, measuredPreview, semanticDiff } = confirmation.approvalSnapshot;
    return {
        previousProposalDiff: projectPreviousProposalDiff(confirmation),
        risk: projectRisk(agentApproval),
        recipes: projectRecipes(readConfirmationAdoptedRecipes(confirmation)),
        measuredPreview: projectMeasuredPreview(measuredPreview, confirmation.projectRevision),
        ...projectSemanticDiff(semanticDiff),
    };
}
