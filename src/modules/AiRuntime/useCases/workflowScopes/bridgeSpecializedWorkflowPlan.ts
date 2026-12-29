import { type WorkflowNativeLiteralUse } from '../../models/MetricGoalAdmission';
import { type ProjectContext } from '../../models/ProjectContext';
import { type RuntimeAction } from '../../models/RuntimeAction';
import { type WorkflowCapabilityId } from '../../models/WorkflowCapability';
import { type LlmActionRejection } from '../../transformers/llmActionBridge';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import { type BatchLocalActionIdentity } from '../batchBindings/BatchLocalActionIdentity';
import { type getCompilerSidechainRouteDeviceAdmissions } from '../batchBindings/getCompilerSidechainRouteDeviceAdmissions';

import { bridgeBackingVocalPlatePlan } from './bridgeBackingVocalPlatePlan';
import { bridgeDrumRenderComparisonPlan } from './bridgeDrumRenderComparisonPlan';
import { bridgeSharedVocalFxBusesPlan } from './bridgeSharedVocalFxBusesPlan';
import { getArticulationTransferPromptScope } from './getArticulationTransferPromptScope';
import {
    getBassProcessingCopyPromptScope,
    type BassProcessingCopyRequestScope,
} from './getBassProcessingCopyPromptScope';
import {
    getDrumPreviewBranchesPromptScope,
    type DrumPreviewBranchesRequestScope,
} from './getDrumPreviewBranchesPromptScope';
import { getDrumRoutingPromptScope } from './getDrumRoutingPromptScope';
import {
    getMidiOverlapTransformPromptScope,
    type MidiOverlapTransformRequestScope,
} from './getMidiOverlapTransformPromptScope';
import { getSidechainRoutingPromptScope } from './getSidechainRoutingPromptScope';
import {
    getSyncopatedArpeggioPromptScope,
    type SyncopatedArpeggioRequestScope,
} from './getSyncopatedArpeggioPromptScope';

export type SpecializedWorkflowScopes = {
    bassProcessingCopyScope?: BassProcessingCopyRequestScope;
    midiOverlapTransformScope?: MidiOverlapTransformRequestScope;
    drumPreviewBranchesScope?: DrumPreviewBranchesRequestScope;
    syncopatedArpeggioScope?: SyncopatedArpeggioRequestScope;
};

export type BridgeSpecializedWorkflowResult =
    | {
          status: 'expanded';
          actions: RuntimeAction[];
          batchLocalActionIdentities: BatchLocalActionIdentity[];
          providerKnownTargetIds: string[];
          appOwnedRenderTailSeconds?: number;
          nativeLiteralUses?: WorkflowNativeLiteralUse[];
      }
    | { status: 'rejected'; rejection: LlmActionRejection }
    | {
          status: 'continue';
          effectiveCalls: readonly ToolCallResult[];
          sidechainRouteDeviceAdmissions: ReturnType<typeof getCompilerSidechainRouteDeviceAdmissions>;
          scopes: SpecializedWorkflowScopes;
      };

function batchRejection(reason: string): BridgeSpecializedWorkflowResult {
    return { status: 'rejected', rejection: { index: 0, name: '<batch>', reason } };
}

function tryExpandedWorkflow(input: {
    calls: readonly ToolCallResult[];
    context: ProjectContext;
    workflowCapabilityId: WorkflowCapabilityId | undefined;
}): BridgeSpecializedWorkflowResult | null {
    const { calls, context, workflowCapabilityId } = input;
    const sharedVocal = bridgeSharedVocalFxBusesPlan({
        calls,
        context,
        selected: workflowCapabilityId === 'shared-vocal-fx-buses',
    });
    if (sharedVocal.status === 'rejected') {
        return batchRejection(sharedVocal.reason);
    }
    if (sharedVocal.status === 'accepted') {
        return {
            status: 'expanded',
            actions: sharedVocal.actions,
            batchLocalActionIdentities: sharedVocal.identities,
            providerKnownTargetIds: sharedVocal.providerKnownTargetIds,
        };
    }

    const drumRender = bridgeDrumRenderComparisonPlan({
        calls,
        context,
        selected: workflowCapabilityId === 'drum-render-comparison',
    });
    if (drumRender.status === 'rejected') {
        return batchRejection(drumRender.reason);
    }
    if (drumRender.status === 'accepted') {
        return {
            status: 'expanded',
            actions: drumRender.actions,
            appOwnedRenderTailSeconds: drumRender.renderTailSeconds,
            batchLocalActionIdentities: drumRender.identities,
            providerKnownTargetIds: drumRender.providerKnownTargetIds,
        };
    }

    const vocalPlate = bridgeBackingVocalPlatePlan({
        calls,
        context,
        selected: workflowCapabilityId === 'backing-vocal-plate',
    });
    if (vocalPlate.status === 'rejected') {
        return batchRejection(vocalPlate.reason);
    }
    if (vocalPlate.status === 'accepted') {
        return {
            status: 'expanded',
            actions: vocalPlate.actions,
            nativeLiteralUses: vocalPlate.nativeLiteralUses,
            appOwnedRenderTailSeconds: vocalPlate.renderTailSeconds,
            batchLocalActionIdentities: vocalPlate.identities,
            providerKnownTargetIds: vocalPlate.providerKnownTargetIds,
        };
    }

    return null;
}

function validateBassProcessingCopy(
    calls: readonly ToolCallResult[],
    context: ProjectContext,
    workflowCapabilityId: WorkflowCapabilityId | undefined
):
    | { status: 'rejected'; reason: string }
    | { status: 'ok'; calls: readonly ToolCallResult[]; scope?: BassProcessingCopyRequestScope } {
    let scope: ReturnType<typeof getBassProcessingCopyPromptScope> | { status: 'none' } = { status: 'none' };
    if (workflowCapabilityId === 'bass-processing-copy') {
        scope = getBassProcessingCopyPromptScope(context);
    }
    const providerCalls = calls.filter((call) => call.name === 'addAdjustmentRegion');
    if (scope.status === 'invalid') {
        return { status: 'rejected', reason: scope.reason };
    }
    if (scope.status === 'none' && providerCalls.length > 0) {
        return { status: 'rejected', reason: 'Adjustment-region planning requires the exact EX-03 capability' };
    }
    if (scope.status !== 'request') {
        return { status: 'ok', calls };
    }
    const expectedPlan = scope.capability.exactPlan;
    const matches =
        providerCalls.length === calls.length &&
        providerCalls.length === expectedPlan.length &&
        expectedPlan.every((expected) =>
            providerCalls.some(
                (call) =>
                    call.arguments.layerId === expected.layerId &&
                    call.arguments.startBeat === expected.startBeat &&
                    call.arguments.endBeat === expected.endBeat &&
                    call.arguments.blend === expected.blend &&
                    call.arguments.fadeInBeats === expected.fadeInBeats &&
                    call.arguments.fadeOutBeats === expected.fadeOutBeats
            )
        ) &&
        new Set(providerCalls.map((call) => JSON.stringify(call.arguments))).size === providerCalls.length;
    if (!matches) {
        return { status: 'rejected', reason: 'Provider plan does not match the complete EX-03 processing copy' };
    }
    const ordered = expectedPlan.flatMap((expected) => {
        const match = providerCalls.find(
            (call) =>
                call.arguments.layerId === expected.layerId &&
                call.arguments.startBeat === expected.startBeat &&
                call.arguments.endBeat === expected.endBeat &&
                call.arguments.blend === expected.blend &&
                call.arguments.fadeInBeats === expected.fadeInBeats &&
                call.arguments.fadeOutBeats === expected.fadeOutBeats
        );
        return match ? [match] : [];
    });
    return { status: 'ok', calls: ordered, scope };
}

function validateArticulationTransfer(
    calls: readonly ToolCallResult[],
    context: ProjectContext,
    workflowCapabilityId: WorkflowCapabilityId | undefined
): { status: 'rejected'; reason: string } | { status: 'ok'; calls: readonly ToolCallResult[] } {
    if (workflowCapabilityId !== 'articulation-transfer') {
        return { status: 'ok', calls };
    }
    const scope = getArticulationTransferPromptScope(context);
    if (scope.status === 'invalid') {
        return { status: 'rejected', reason: scope.reason };
    }
    const transfers = calls.filter((call) => call.name === 'copyMidiArticulations');
    const keys: string[] = [];
    for (const call of transfers) {
        const { sourceClipId, targetClipId } = call.arguments;
        if (typeof sourceClipId === 'string' && typeof targetClipId === 'string') {
            keys.push(`${sourceClipId}\u0000${targetClipId}`);
        }
    }
    const exactKeys = scope.clipPairs.map((pair) => `${pair.sourceClipId}\u0000${pair.targetClipId}`);
    const keySet = new Set(keys);
    const matches =
        transfers.length === calls.length &&
        keys.length === calls.length &&
        keySet.size === keys.length &&
        keys.length === exactKeys.length &&
        exactKeys.every((key) => keySet.has(key));
    if (!matches) {
        return {
            status: 'rejected',
            reason: 'Provider plan does not match the complete MF-03 articulation clip-pair set',
        };
    }
    const ordered = scope.clipPairs.flatMap((pair) => {
        const match = transfers.find(
            (call) =>
                call.arguments.sourceClipId === pair.sourceClipId && call.arguments.targetClipId === pair.targetClipId
        );
        return match ? [match] : [];
    });
    return { status: 'ok', calls: ordered };
}

function validateMidiOverlapTransform(
    calls: readonly ToolCallResult[],
    context: ProjectContext,
    workflowCapabilityId: WorkflowCapabilityId | undefined
):
    | { status: 'rejected'; reason: string }
    | { status: 'ok'; calls: readonly ToolCallResult[]; scope?: MidiOverlapTransformRequestScope } {
    if (workflowCapabilityId !== 'midi-overlap-shortening') {
        return { status: 'ok', calls };
    }
    const scope = getMidiOverlapTransformPromptScope(context);
    if (scope.status === 'invalid') {
        return { status: 'rejected', reason: scope.reason };
    }
    const transforms = calls.filter((call) => call.name === 'removeShortMidiOverlaps');
    const clipIds = transforms.flatMap((call) =>
        typeof call.arguments.clipId === 'string' ? [call.arguments.clipId] : []
    );
    const clipIdSet = new Set(clipIds);
    const expectedClipIds = scope.entries.map(({ clipId }) => clipId);
    const matches =
        transforms.length === calls.length &&
        clipIds.length === calls.length &&
        clipIdSet.size === clipIds.length &&
        clipIds.length === expectedClipIds.length &&
        expectedClipIds.every((clipId) => clipIdSet.has(clipId)) &&
        transforms.every((call) => call.arguments.maximumOverlapMs === scope.maximumOverlapMs);
    if (!matches) {
        return {
            status: 'rejected',
            reason: 'Provider plan does not match the complete EX-04 selected MIDI clip set',
        };
    }
    const ordered = expectedClipIds.flatMap((clipId) => {
        const match = transforms.find((call) => call.arguments.clipId === clipId);
        return match ? [match] : [];
    });
    return { status: 'ok', calls: ordered, scope };
}

function matchesSyncopatedArpeggioCall(
    providerAction: ToolCallResult | undefined,
    clipId: string
): providerAction is ToolCallResult {
    return (
        providerAction !== undefined &&
        providerAction.arguments.clipId === clipId &&
        providerAction.arguments.pattern === 'up' &&
        providerAction.arguments.rate === 8 &&
        providerAction.arguments.octaves === 1 &&
        providerAction.arguments.gate === 50
    );
}

function validateSyncopatedArpeggio(
    calls: readonly ToolCallResult[],
    context: ProjectContext,
    workflowCapabilityId: WorkflowCapabilityId | undefined
):
    | { status: 'rejected'; reason: string }
    | { status: 'ok'; calls: readonly ToolCallResult[]; scope?: SyncopatedArpeggioRequestScope } {
    let scope: ReturnType<typeof getSyncopatedArpeggioPromptScope> | { status: 'none' } = { status: 'none' };
    if (workflowCapabilityId === 'syncopated-arpeggio') {
        scope = getSyncopatedArpeggioPromptScope(context);
    }
    const arpeggioCalls = calls.filter((call) => call.name === 'arpeggiate');
    if (scope.status === 'invalid') {
        return { status: 'rejected', reason: scope.reason };
    }
    if (scope.status === 'none' && arpeggioCalls.length > 0) {
        return { status: 'rejected', reason: 'Arpeggio planning requires the exact EX-07 capability' };
    }
    if (scope.status !== 'request') {
        return { status: 'ok', calls };
    }
    const providerAction = arpeggioCalls[0];
    if (
        calls.length !== 1 ||
        arpeggioCalls.length !== 1 ||
        !matchesSyncopatedArpeggioCall(providerAction, scope.clipId)
    ) {
        return { status: 'rejected', reason: 'Provider plan does not match the exact EX-07 arpeggio scope' };
    }
    return { status: 'ok', calls: [providerAction], scope };
}

function validateDrumPreviewBranches(
    calls: readonly ToolCallResult[],
    context: ProjectContext,
    workflowCapabilityId: WorkflowCapabilityId | undefined
):
    | { status: 'rejected'; reason: string }
    | { status: 'ok'; calls: readonly ToolCallResult[]; scope?: DrumPreviewBranchesRequestScope } {
    if (workflowCapabilityId !== 'drum-preview-branches') {
        return { status: 'ok', calls };
    }
    const scope = getDrumPreviewBranchesPromptScope(context);
    if (scope.status === 'invalid') {
        return { status: 'rejected', reason: scope.reason };
    }
    const providerActions = calls.filter((call) => call.name === 'createDrumPreviewBranches');
    const providerAction = providerActions[0];
    if (!providerAction) {
        return {
            status: 'rejected',
            reason: 'Provider plan does not match the complete EX-05 preview-branch request',
        };
    }
    const varyingRoles = providerAction.arguments.varyingRoles;
    const matches =
        calls.length === 1 &&
        providerActions.length === 1 &&
        providerAction.arguments.sectionId === scope.section.id &&
        providerAction.arguments.candidateCount === 3 &&
        Array.isArray(varyingRoles) &&
        varyingRoles.length === 2 &&
        varyingRoles[0] === 'snare' &&
        varyingRoles[1] === 'hi-hat';
    if (!matches) {
        return {
            status: 'rejected',
            reason: 'Provider plan does not match the complete EX-05 preview-branch request',
        };
    }
    return { status: 'ok', calls: [providerAction], scope };
}

function validateDrumRouting(
    calls: readonly ToolCallResult[],
    context: ProjectContext,
    workflowCapabilityId: WorkflowCapabilityId | undefined
): { status: 'rejected'; reason: string } | { status: 'ok'; calls: readonly ToolCallResult[] } {
    if (workflowCapabilityId !== 'drum-routing') {
        return { status: 'ok', calls };
    }
    const scope = getDrumRoutingPromptScope(context);
    if (scope.status === 'invalid') {
        return { status: 'rejected', reason: scope.reason };
    }
    const routes = calls.filter((call) => call.name === 'setTrackOutput');
    const trackIds = routes.flatMap((call) =>
        typeof call.arguments.trackId === 'string' ? [call.arguments.trackId] : []
    );
    const trackIdSet = new Set(trackIds);
    const targetIdSet = new Set(scope.targetIds);
    const matches =
        routes.length === calls.length &&
        trackIds.length === calls.length &&
        trackIdSet.size === trackIds.length &&
        trackIds.length === scope.targetIds.length &&
        scope.targetIds.every((trackId) => trackIdSet.has(trackId)) &&
        routes.every((call) => call.arguments.outputId === scope.busId);
    if (!matches) {
        return { status: 'rejected', reason: 'Provider plan does not match the complete MF-01 drum route set' };
    }
    if (targetIdSet.has(scope.protectedReturnId)) {
        return { status: 'rejected', reason: 'MF-01 protected return cannot enter the route target set' };
    }
    const ordered = scope.targetIds.flatMap((trackId) => {
        const route = routes.find((call) => call.arguments.trackId === trackId);
        return route ? [route] : [];
    });
    return { status: 'ok', calls: ordered };
}

function toSidechainRouteKey(call: ToolCallResult): string | null {
    const { sourceTrackId, targetTrackId, targetDeviceId } = call.arguments;
    if (typeof sourceTrackId !== 'string' || typeof targetTrackId !== 'string' || typeof targetDeviceId !== 'string') {
        return null;
    }
    return `${sourceTrackId}\u0000${targetTrackId}\u0000${targetDeviceId}`;
}

function validateSidechainRouting(input: {
    calls: readonly ToolCallResult[];
    context: ProjectContext;
    workflowCapabilityId: WorkflowCapabilityId | undefined;
    hasCompilerEvidence: boolean;
}):
    | { status: 'rejected'; reason: string }
    | {
          status: 'ok';
          calls: readonly ToolCallResult[];
          admissions: ReturnType<typeof getCompilerSidechainRouteDeviceAdmissions>;
      } {
    const { calls, context, workflowCapabilityId } = input;
    if (workflowCapabilityId !== 'sidechain-routing') {
        return { status: 'ok', calls, admissions: [] };
    }
    const scope = getSidechainRoutingPromptScope(context);
    if (scope.status === 'invalid') {
        return { status: 'rejected', reason: scope.reason };
    }
    if (scope.status !== 'request') {
        return { status: 'ok', calls, admissions: [] };
    }
    const routes = calls.filter((call) => call.name === 'addSidechainRoute');
    const routeKeys = routes.map(toSidechainRouteKey).filter((key): key is string => key !== null);
    const exactRouteKeys = scope.routes.map(
        (route) => `${route.sourceTrackId}\u0000${route.targetTrackId}\u0000${route.targetDeviceId}`
    );
    const routeKeySet = new Set(routeKeys);
    const matches =
        routes.length === calls.length &&
        routeKeys.length === calls.length &&
        routeKeySet.size === routeKeys.length &&
        routeKeys.length === exactRouteKeys.length &&
        exactRouteKeys.every((key) => routeKeySet.has(key));
    if (!matches) {
        return { status: 'rejected', reason: 'Provider plan does not match the complete MF-06 sidechain route set' };
    }
    const ordered = scope.routes.flatMap((route) => {
        const match = routes.find(
            (call) =>
                call.arguments.sourceTrackId === route.sourceTrackId &&
                call.arguments.targetTrackId === route.targetTrackId &&
                call.arguments.targetDeviceId === route.targetDeviceId
        );
        return match ? [match] : [];
    });
    return { status: 'ok', calls: ordered, admissions: scope.routes };
}

function runScopedWorkflowValidators(input: {
    calls: readonly ToolCallResult[];
    context: ProjectContext;
    workflowCapabilityId: WorkflowCapabilityId | undefined;
}):
    | { status: 'rejected'; reason: string }
    | { status: 'ok'; calls: readonly ToolCallResult[]; scopes: SpecializedWorkflowScopes } {
    let effectiveCalls = input.calls;
    const scopes: SpecializedWorkflowScopes = {};
    const bass = validateBassProcessingCopy(effectiveCalls, input.context, input.workflowCapabilityId);
    if (bass.status === 'rejected') {
        return bass;
    }
    effectiveCalls = bass.calls;
    if (bass.scope !== undefined) {
        scopes.bassProcessingCopyScope = bass.scope;
    }
    const articulation = validateArticulationTransfer(effectiveCalls, input.context, input.workflowCapabilityId);
    if (articulation.status === 'rejected') {
        return articulation;
    }
    effectiveCalls = articulation.calls;
    const midiOverlap = validateMidiOverlapTransform(effectiveCalls, input.context, input.workflowCapabilityId);
    if (midiOverlap.status === 'rejected') {
        return midiOverlap;
    }
    effectiveCalls = midiOverlap.calls;
    if (midiOverlap.scope !== undefined) {
        scopes.midiOverlapTransformScope = midiOverlap.scope;
    }
    const arpeggio = validateSyncopatedArpeggio(effectiveCalls, input.context, input.workflowCapabilityId);
    if (arpeggio.status === 'rejected') {
        return arpeggio;
    }
    effectiveCalls = arpeggio.calls;
    if (arpeggio.scope !== undefined) {
        scopes.syncopatedArpeggioScope = arpeggio.scope;
    }
    return { status: 'ok', calls: effectiveCalls, scopes };
}

/**
 * Validates and normalizes explicitly selected specialized workflow plans (EX-01, EX-03, EX-04,
 * EX-05, EX-06, EX-07, EX-08, EX-11, MF-01, MF-03, MF-06) using pure project-capability inspection.
 */
export function bridgeSpecializedWorkflowPlan(input: {
    calls: readonly ToolCallResult[];
    context: ProjectContext;
    workflowCapabilityId: WorkflowCapabilityId | undefined;
    hasCompilerEvidence: boolean;
}): BridgeSpecializedWorkflowResult {
    const expanded = tryExpandedWorkflow(input);
    if (expanded !== null) {
        return expanded;
    }
    const scoped = runScopedWorkflowValidators(input);
    if (scoped.status === 'rejected') {
        return batchRejection(scoped.reason);
    }
    let effectiveCalls = scoped.calls;
    const scopes = scoped.scopes;

    const drumBranches = validateDrumPreviewBranches(effectiveCalls, input.context, input.workflowCapabilityId);
    if (drumBranches.status === 'rejected') {
        return batchRejection(drumBranches.reason);
    }
    effectiveCalls = drumBranches.calls;
    if (drumBranches.scope !== undefined) {
        scopes.drumPreviewBranchesScope = drumBranches.scope;
    }

    const drumRouting = validateDrumRouting(effectiveCalls, input.context, input.workflowCapabilityId);
    if (drumRouting.status === 'rejected') {
        return batchRejection(drumRouting.reason);
    }
    effectiveCalls = drumRouting.calls;

    const sidechain = validateSidechainRouting({
        calls: effectiveCalls,
        context: input.context,
        workflowCapabilityId: input.workflowCapabilityId,
        hasCompilerEvidence: input.hasCompilerEvidence,
    });
    if (sidechain.status === 'rejected') {
        return batchRejection(sidechain.reason);
    }
    effectiveCalls = sidechain.calls;

    return {
        status: 'continue',
        effectiveCalls,
        sidechainRouteDeviceAdmissions: sidechain.admissions,
        scopes,
    };
}
