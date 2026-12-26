import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';
import { type WorkflowCapabilityId } from '../../models/WorkflowCapability';

import { getArticulationTransferPromptScope } from './getArticulationTransferPromptScope';
import { getBackingVocalPlatePromptScope } from './getBackingVocalPlatePromptScope';
import { getBassProcessingCopyPromptScope } from './getBassProcessingCopyPromptScope';
import { getDrumPreviewBranchesPromptScope } from './getDrumPreviewBranchesPromptScope';
import { getDrumRenderComparisonPromptScope } from './getDrumRenderComparisonPromptScope';
import { getDrumRoutingPromptScope } from './getDrumRoutingPromptScope';
import { getMidiOverlapTransformPromptScope } from './getMidiOverlapTransformPromptScope';
import { getSharedVocalFxBusesPromptScope } from './getSharedVocalFxBusesPromptScope';
import { getSidechainRoutingPromptScope } from './getSidechainRoutingPromptScope';
import { getSyncopatedArpeggioPromptScope } from './getSyncopatedArpeggioPromptScope';

export type ApplicationProtectedObject = { id: string; name: string };

function readArticulationProtections(context: ProjectContext): ApplicationProtectedObject[] {
    const scope = getArticulationTransferPromptScope(context);
    if (scope.status !== 'request') {
        return [];
    }
    return [
        ...scope.protectedClipIds.map((clipId) => ({
            id: clipId,
            name: context.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId)?.name ?? clipId,
        })),
        ...scope.clipPairs.map((pair) => ({
            id: `${pair.targetClipId}:non-articulation`,
            name: `${pair.targetClipName} pitches, velocities, timing, and expression`,
        })),
    ];
}

const WORKFLOW_PROTECTION_READERS: Partial<
    Record<WorkflowCapabilityId, (context: ProjectContext) => ApplicationProtectedObject[]>
> = {
    'drum-routing': (context) => {
        const scope = getDrumRoutingPromptScope(context);
        return scope.status === 'request' ? [{ id: scope.protectedReturnId, name: scope.protectedReturnName }] : [];
    },
    'drum-render-comparison': (context) => {
        const scope = getDrumRenderComparisonPromptScope(context);
        return scope.status === 'request' ? scope.protectedObjects : [];
    },
    'drum-preview-branches': (context) => {
        const scope = getDrumPreviewBranchesPromptScope(context);
        return scope.status === 'request' ? scope.protectedObjects : [];
    },
    'shared-vocal-fx-buses': (context) => {
        const scope = getSharedVocalFxBusesPromptScope(context);
        return scope.status === 'request' ? scope.protectedObjects : [];
    },
    'articulation-transfer': readArticulationProtections,
    'backing-vocal-plate': (context) => {
        const scope = getBackingVocalPlatePromptScope(context);
        return scope.status === 'request' ? scope.protectedObjects : [];
    },
    'bass-processing-copy': (context) => {
        const scope = getBassProcessingCopyPromptScope(context);
        return scope.status === 'request' ? scope.protectedObjects : [];
    },
    'midi-overlap-shortening': (context) => {
        const scope = getMidiOverlapTransformPromptScope(context);
        return scope.status === 'request' ? scope.protectedObjects : [];
    },
    'syncopated-arpeggio': (context) => {
        const scope = getSyncopatedArpeggioPromptScope(context);
        return scope.status === 'request' ? scope.protectedObjects : [];
    },
};

function readWorkflowProtectedObjects(
    workflowCapabilityId: WorkflowCapabilityId | undefined,
    context: ProjectContext
): ApplicationProtectedObject[] {
    if (workflowCapabilityId === undefined) {
        return [];
    }
    const reader = WORKFLOW_PROTECTION_READERS[workflowCapabilityId];
    return reader === undefined ? [] : reader(context);
}

/**
 * Derives structural protected objects from application state, batch actions, and the selected
 * specialized workflow capability. Never scrapes English prompt text.
 */
export function getApplicationProtectedObjects(input: {
    actions: readonly AppAction[];
    context: ProjectContext;
    workflowCapabilityId?: WorkflowCapabilityId;
}): ApplicationProtectedObject[] {
    const { actions, context, workflowCapabilityId } = input;
    const protections: ApplicationProtectedObject[] = [];
    if (actions.some((action) => action.type === 'importStemSet')) {
        for (const track of context.tracks) {
            protections.push({ id: track.id, name: track.name });
        }
    }
    if (workflowCapabilityId === 'sidechain-routing' || actions.some((action) => action.type === 'addSidechainRoute')) {
        const sidechainScope = getSidechainRoutingPromptScope(context);
        if (sidechainScope.status === 'request') {
            for (const target of sidechainScope.protectedTargets) {
                protections.push({ id: target.id, name: target.name });
            }
        }
    }
    protections.push(...readWorkflowProtectedObjects(workflowCapabilityId, context));
    return [...new Map(protections.map((protection) => [protection.id, protection])).values()];
}
