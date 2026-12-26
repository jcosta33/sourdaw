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
    const drumRoutingScope = workflowCapabilityId === 'drum-routing' ? getDrumRoutingPromptScope(context) : null;
    const drumRoutingProtections =
        drumRoutingScope?.status === 'request'
            ? [{ id: drumRoutingScope.protectedReturnId, name: drumRoutingScope.protectedReturnName }]
            : [];
    const drumRenderComparisonScope =
        workflowCapabilityId === 'drum-render-comparison' ? getDrumRenderComparisonPromptScope(context) : null;
    const drumRenderComparisonProtections =
        drumRenderComparisonScope?.status === 'request' ? drumRenderComparisonScope.protectedObjects : [];
    const drumPreviewBranchesScope =
        workflowCapabilityId === 'drum-preview-branches' ? getDrumPreviewBranchesPromptScope(context) : null;
    const drumPreviewBranchProtections =
        drumPreviewBranchesScope?.status === 'request' ? drumPreviewBranchesScope.protectedObjects : [];
    const sidechainRoutingScope =
        workflowCapabilityId === 'sidechain-routing' || actions.some((action) => action.type === 'addSidechainRoute')
            ? getSidechainRoutingPromptScope(context)
            : null;
    const sidechainRoutingProtections =
        sidechainRoutingScope?.status === 'request'
            ? sidechainRoutingScope.protectedTargets.map(({ id, name }) => ({ id, name }))
            : [];
    const sharedVocalFxBusesScope =
        workflowCapabilityId === 'shared-vocal-fx-buses' ? getSharedVocalFxBusesPromptScope(context) : null;
    const sharedVocalFxBusesProtections =
        sharedVocalFxBusesScope?.status === 'request' ? sharedVocalFxBusesScope.protectedObjects : [];
    const articulationTransferScope =
        workflowCapabilityId === 'articulation-transfer' ? getArticulationTransferPromptScope(context) : null;
    const articulationProtections =
        articulationTransferScope?.status === 'request'
            ? [
                  ...articulationTransferScope.protectedClipIds.map((clipId) => ({
                      id: clipId,
                      name:
                          context.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId)?.name ??
                          clipId,
                  })),
                  ...articulationTransferScope.clipPairs.map((pair) => ({
                      id: `${pair.targetClipId}:non-articulation`,
                      name: `${pair.targetClipName} pitches, velocities, timing, and expression`,
                  })),
              ]
            : [];
    const backingVocalPlateScope =
        workflowCapabilityId === 'backing-vocal-plate' ? getBackingVocalPlatePromptScope(context) : null;
    const backingVocalPlateProtections =
        backingVocalPlateScope?.status === 'request' ? backingVocalPlateScope.protectedObjects : [];
    const bassProcessingCopyScope =
        workflowCapabilityId === 'bass-processing-copy' ? getBassProcessingCopyPromptScope(context) : null;
    const bassProcessingCopyProtections =
        bassProcessingCopyScope?.status === 'request' ? bassProcessingCopyScope.protectedObjects : [];
    const midiOverlapTransformScope =
        workflowCapabilityId === 'midi-overlap-shortening' ? getMidiOverlapTransformPromptScope(context) : null;
    const midiOverlapTransformProtections =
        midiOverlapTransformScope?.status === 'request' ? midiOverlapTransformScope.protectedObjects : [];
    const syncopatedArpeggioScope =
        workflowCapabilityId === 'syncopated-arpeggio' ? getSyncopatedArpeggioPromptScope(context) : null;
    const syncopatedArpeggioProtections =
        syncopatedArpeggioScope?.status === 'request' ? syncopatedArpeggioScope.protectedObjects : [];
    const protections = [
        ...(actions.some((action) => action.type === 'importStemSet')
            ? context.tracks.map(({ id, name }) => ({ id, name }))
            : []),
        ...drumRoutingProtections,
        ...drumRenderComparisonProtections,
        ...drumPreviewBranchProtections,
        ...sidechainRoutingProtections,
        ...sharedVocalFxBusesProtections,
        ...articulationProtections,
        ...backingVocalPlateProtections,
        ...bassProcessingCopyProtections,
        ...midiOverlapTransformProtections,
        ...syncopatedArpeggioProtections,
    ];
    return [...new Map(protections.map((protection) => [protection.id, protection])).values()];
}
