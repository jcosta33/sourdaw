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

function readWorkflowProtectedObjects(
    workflowCapabilityId: WorkflowCapabilityId | undefined,
    context: ProjectContext
): ApplicationProtectedObject[] {
    switch (workflowCapabilityId) {
        case 'drum-routing': {
            const scope = getDrumRoutingPromptScope(context);
            return scope.status === 'request' ? [{ id: scope.protectedReturnId, name: scope.protectedReturnName }] : [];
        }
        case 'drum-render-comparison': {
            const scope = getDrumRenderComparisonPromptScope(context);
            return scope.status === 'request' ? scope.protectedObjects : [];
        }
        case 'drum-preview-branches': {
            const scope = getDrumPreviewBranchesPromptScope(context);
            return scope.status === 'request' ? scope.protectedObjects : [];
        }
        case 'shared-vocal-fx-buses': {
            const scope = getSharedVocalFxBusesPromptScope(context);
            return scope.status === 'request' ? scope.protectedObjects : [];
        }
        case 'articulation-transfer':
            return readArticulationProtections(context);
        case 'backing-vocal-plate': {
            const scope = getBackingVocalPlatePromptScope(context);
            return scope.status === 'request' ? scope.protectedObjects : [];
        }
        case 'bass-processing-copy': {
            const scope = getBassProcessingCopyPromptScope(context);
            return scope.status === 'request' ? scope.protectedObjects : [];
        }
        case 'midi-overlap-shortening': {
            const scope = getMidiOverlapTransformPromptScope(context);
            return scope.status === 'request' ? scope.protectedObjects : [];
        }
        case 'syncopated-arpeggio': {
            const scope = getSyncopatedArpeggioPromptScope(context);
            return scope.status === 'request' ? scope.protectedObjects : [];
        }
        default:
            return [];
    }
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
    const stemImportProtections = actions.some((action) => action.type === 'importStemSet')
        ? context.tracks.map(({ id, name }) => ({ id, name }))
        : [];
    const sidechainScope =
        workflowCapabilityId === 'sidechain-routing' || actions.some((action) => action.type === 'addSidechainRoute')
            ? getSidechainRoutingPromptScope(context)
            : null;
    const sidechainProtections =
        sidechainScope?.status === 'request'
            ? sidechainScope.protectedTargets.map(({ id, name }) => ({ id, name }))
            : [];
    const protections = [
        ...stemImportProtections,
        ...sidechainProtections,
        ...readWorkflowProtectedObjects(workflowCapabilityId, context),
    ];
    return [...new Map(protections.map((protection) => [protection.id, protection])).values()];
}
