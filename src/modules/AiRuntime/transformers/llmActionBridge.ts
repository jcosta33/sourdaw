import { MAX_LLM_ACTIONS_PER_BATCH } from '../models/LlmActionLimits';
import { type ProjectContext } from '../models/ProjectContext';
import { type RuntimeAction } from '../models/RuntimeAction';

import {
    type LlmActionBridgeResult,
    type LlmActionRejection,
    type MarkerPlanningSignature,
    type SectionPlanningSignature,
    type SidechainRouteDeviceAdmission,
} from './llmActionBridgeContracts';
import { bridgeAutomationRangeToolCall } from './llmActionStrategies/automationRangeStrategy';
import { findClip, hasExactKeys, isFiniteNumber, rejection } from './llmActionStrategies/bridgeArgumentGuards';
import { bridgeClipToolCall } from './llmActionStrategies/clipStrategy';
import { bridgeCoreAutomationToolCall } from './llmActionStrategies/coreAutomationStrategy';
import { bridgeDeviceToolCall } from './llmActionStrategies/deviceStrategy';
import { bridgeMarkerSectionToolCall } from './llmActionStrategies/markerSectionStrategy';
import { bridgeMasterVcaToolCall } from './llmActionStrategies/masterVcaStrategy';
import { bridgeMidiToolCall } from './llmActionStrategies/midiStrategy';
import { bridgeRoutingToolCall } from './llmActionStrategies/routingStrategy';
import { bridgeTimelineEditToolCall, type TimelineEditPorts } from './llmActionStrategies/timelineEditStrategy';
import { bridgeTrackToolCall } from './llmActionStrategies/trackStrategy';
import { bridgeTransportTimelineToolCall } from './llmActionStrategies/transportTimelineStrategy';
import { getAutomationPointLaneId } from './llmAutomationPointLaneId';
import { getAutomationTransformLaneId } from './llmAutomationTransformLaneId';
import { getClipDestinationTrackIds } from './llmClipDestinationTrackIds';
import { getClipLifecycleKind } from './llmClipLifecycleKind';
import { getClipTargetIds } from './llmClipTargetIds';
import { getDeviceBatchTarget } from './llmDeviceBatchTarget';
import { getMovedClipAutomationLaneIds } from './llmMovedClipAutomationLaneIds';
import { getMutationKeys } from './llmMutationKeys';
import { applyAcceptedRoutingAction } from './llmRoutingProjection';
import { hasInvalidatingSidechainLifecycleMutation } from './llmSidechainLifecycle';
import { getSplitDuplicateSubjects } from './llmSplitDuplicateSubjects';
import { type ToolCallResult } from './toolCallParser';

export type {
    LlmActionBridgeResult,
    LlmActionRejection,
    MarkerPlanningSignature,
    SectionPlanningSignature,
} from './llmActionBridgeContracts';

type BridgeLlmToolCallsInput = {
    acceptsSidechainInput: (deviceType: string) => boolean;
    calls: readonly ToolCallResult[];
    context: ProjectContext;
    markerSignatures?: readonly MarkerPlanningSignature[];
    projectPunchRegion: ProjectPunchRegion;
    sectionSignatures?: readonly SectionPlanningSignature[];
    sidechainRouteDeviceAdmissions?: readonly SidechainRouteDeviceAdmission[];
    yeastRacks?: Parameters<typeof bridgeDeviceToolCall>[0]['yeastRacks'];
    parseYeastArpPattern?: Parameters<typeof bridgeDeviceToolCall>[0]['parseYeastArpPattern'];
    isYeastScalarValue?: Parameters<typeof bridgeDeviceToolCall>[0]['isYeastScalarValue'];
    mintYeastProcessorId?: () => string;
    timelineEditPorts?: TimelineEditPorts;
};

type PunchRegion = Pick<ProjectContext, 'punchInBeat' | 'punchOutBeat'>;
type ProjectPunchRegion = (input: {
    beat: number;
    current: PunchRegion;
    edge: 'in' | 'out';
}) => Partial<PunchRegion> | null;

type BridgeToolCallInput = {
    acceptsSidechainInput: (deviceType: string) => boolean;
    call: ToolCallResult;
    context: ProjectContext;
    index: number;
    markerSignatures: readonly MarkerPlanningSignature[];
    projectPunchRegion: ProjectPunchRegion;
    sectionSignatures: readonly SectionPlanningSignature[];
    sidechainRouteDeviceAdmissions: readonly SidechainRouteDeviceAdmission[];
    timelineEditPorts: TimelineEditPorts | undefined;
    yeastRacks: Parameters<typeof bridgeDeviceToolCall>[0]['yeastRacks'];
    parseYeastArpPattern: Parameters<typeof bridgeDeviceToolCall>[0]['parseYeastArpPattern'];
    isYeastScalarValue: Parameters<typeof bridgeDeviceToolCall>[0]['isYeastScalarValue'];
    mintYeastProcessorId: (() => string) | undefined;
};

function bridgeToolCall({
    acceptsSidechainInput,
    call,
    context,
    index,
    markerSignatures,
    projectPunchRegion,
    sectionSignatures,
    sidechainRouteDeviceAdmissions,
    timelineEditPorts,
    yeastRacks,
    parseYeastArpPattern,
    isYeastScalarValue,
    mintYeastProcessorId,
}: BridgeToolCallInput): RuntimeAction | LlmActionRejection {
    const transportTimelineResult = bridgeTransportTimelineToolCall({ call, context, index, projectPunchRegion });
    if (transportTimelineResult !== null) {
        return transportTimelineResult;
    }

    const markerSectionResult = bridgeMarkerSectionToolCall({ call, index, markerSignatures, sectionSignatures });
    if (markerSectionResult !== null) {
        return markerSectionResult;
    }

    const masterVcaResult = bridgeMasterVcaToolCall({ call, context, index });
    if (masterVcaResult !== null) {
        return masterVcaResult;
    }

    const coreAutomationResult = bridgeCoreAutomationToolCall({ call, context, index });
    if (coreAutomationResult !== null) {
        return coreAutomationResult;
    }

    const trackResult = bridgeTrackToolCall({ call, context, index });
    if (trackResult !== null) {
        return trackResult;
    }

    const routingResult = bridgeRoutingToolCall({
        acceptsSidechainInput,
        call,
        context,
        index,
        sidechainRouteDeviceAdmissions,
    });
    if (routingResult !== null) {
        return routingResult;
    }

    const deviceResult = bridgeDeviceToolCall({
        call,
        context,
        index,
        sectionSignatures,
        yeastRacks,
        parseYeastArpPattern,
        isYeastScalarValue,
        mintYeastProcessorId,
    });
    if (deviceResult !== null) {
        return deviceResult;
    }

    const clipResult = bridgeClipToolCall({ call, context, index });
    if (clipResult !== null) {
        return clipResult;
    }

    const midiResult = bridgeMidiToolCall({ call, context, index });
    if (midiResult !== null) {
        return midiResult;
    }

    const automationRangeResult = bridgeAutomationRangeToolCall({ call, context, index, sectionSignatures });
    if (automationRangeResult !== null) {
        return automationRangeResult;
    }

    const timelineEditResult = bridgeTimelineEditToolCall({ call, context, index, timelineEditPorts });
    if (timelineEditResult !== null) {
        return timelineEditResult;
    }

    return rejection(index, call.name, 'Tool is not in the executable LLM allowlist');
}

function getProspectiveLoopContext(calls: readonly ToolCallResult[], context: ProjectContext): ProjectContext {
    for (const call of calls) {
        const args = call.arguments;
        if (
            call.name === 'setLoopRegion' &&
            hasExactKeys(args, ['startBeat', 'endBeat']) &&
            isFiniteNumber(args.startBeat) &&
            isFiniteNumber(args.endBeat) &&
            args.startBeat >= 0 &&
            args.endBeat > args.startBeat
        ) {
            return { ...context, loopStart: args.startBeat, loopEnd: args.endBeat };
        }
    }
    return context;
}

function canonicalizeLoopActionOrder(actions: RuntimeAction[]): RuntimeAction[] {
    const loopEnabledIndex = actions.findIndex((action) => action.type === 'setLoopEnabled');
    const loopRegionIndex = actions.findIndex((action) => action.type === 'setLoopRegion');
    if (loopEnabledIndex < 0 || loopRegionIndex < 0 || loopRegionIndex < loopEnabledIndex) {
        return actions;
    }
    const orderedActions = [...actions];
    const loopEnabledAction = orderedActions[loopEnabledIndex];
    const loopRegionAction = orderedActions[loopRegionIndex];
    if (!loopEnabledAction || !loopRegionAction) {
        return actions;
    }
    orderedActions[loopEnabledIndex] = loopRegionAction;
    orderedActions[loopRegionIndex] = loopEnabledAction;
    return orderedActions;
}

export function bridgeLlmToolCalls({
    acceptsSidechainInput,
    calls,
    context,
    markerSignatures = [],
    projectPunchRegion,
    sectionSignatures = [],
    sidechainRouteDeviceAdmissions = [],
    timelineEditPorts,
    yeastRacks,
    parseYeastArpPattern,
    isYeastScalarValue,
    mintYeastProcessorId,
}: BridgeLlmToolCallsInput): LlmActionBridgeResult {
    if (calls.length > MAX_LLM_ACTIONS_PER_BATCH) {
        return {
            actions: [],
            rejections: [
                rejection(
                    MAX_LLM_ACTIONS_PER_BATCH,
                    '<batch>',
                    `Provider batch exceeds the ${String(MAX_LLM_ACTIONS_PER_BATCH)}-action limit`
                ),
            ],
        };
    }

    const punchCalls = calls.filter(
        (call) => call.name === 'setPunchIn' || call.name === 'setPunchOut' || call.name === 'setPunchEnabled'
    );
    if (punchCalls.length > 0 && (punchCalls.length !== 1 || calls.length !== 1)) {
        return {
            actions: [],
            rejections: [rejection(0, '<batch>', 'Provider punch command must be the only action in its batch')],
        };
    }

    if (calls.length > 1 && calls.some((call) => call.name === 'setPlayback')) {
        return {
            actions: [],
            rejections: [
                rejection(0, '<batch>', 'Provider runtime playback command must be the only action in its batch'),
            ],
        };
    }

    if (calls.length > 1 && calls.some((call) => call.name === 'stopPlayback')) {
        return {
            actions: [],
            rejections: [
                rejection(0, '<batch>', 'Provider runtime transport command must be the only action in its batch'),
            ],
        };
    }

    if (calls.length > 1 && calls.some((call) => call.name === 'seekPlayhead')) {
        return {
            actions: [],
            rejections: [
                rejection(0, '<batch>', 'Provider runtime transport command must be the only action in its batch'),
            ],
        };
    }

    if (calls.some((call) => call.name === 'clearSolos') && calls.some((call) => call.name === 'soloTrack')) {
        return {
            actions: [],
            rejections: [rejection(0, '<batch>', 'Provider batch mixes clearSolos with per-track solo writes')],
        };
    }

    const removedTrackIds = new Set(
        calls.flatMap((call) =>
            call.name === 'removeTrack' && typeof call.arguments.trackId === 'string' ? [call.arguments.trackId] : []
        )
    );
    const hasRemovedSoloSafeTarget = calls.some(
        (call) =>
            call.name === 'setSoloSafe' &&
            typeof call.arguments.trackId === 'string' &&
            removedTrackIds.has(call.arguments.trackId)
    );
    const hasRemovedClearedSoloTarget =
        calls.some((call) => call.name === 'clearSolos') &&
        context.tracks.some((track) => track.soloed && removedTrackIds.has(track.id));
    if (hasRemovedSoloSafeTarget || hasRemovedClearedSoloTarget) {
        return {
            actions: [],
            rejections: [
                rejection(0, '<batch>', 'Provider batch mixes solo-state writes with removal of the same track'),
            ],
        };
    }

    let prospectiveContext = getProspectiveLoopContext(calls, context);
    const hasSidechainCall = calls.some(
        (call) => call.name === 'addSidechainRoute' || call.name === 'removeSidechainRoute'
    );

    const actions: RuntimeAction[] = [];
    const rejections: LlmActionRejection[] = [];
    const mutationKeys = new Set<string>();
    const clipTargetIds = new Set<string>();
    const removedClipIds = new Set<string>();
    const lockClipTargetIds = new Set<string>();
    const clipTrackIds = new Set<string>();
    const removedClipTrackIds = new Set<string>();
    const deviceTargetIds = new Set<string>();
    const removedDeviceIds = new Set<string>();
    const addedDeviceTrackIds = new Set<string>();
    const removedDeviceTrackIds = new Set<string>();
    const automationPointWriteLaneIds = new Set<string>();
    const automationTransformLaneIds = new Set<string>();
    const movedClipAutomationLaneIds = new Set<string>();
    const splitClipIds = new Set<string>();
    const splitClipOwnerTrackIds = new Set<string>();
    const duplicatedClipSourceIds = new Set<string>();
    const duplicatedTrackIds = new Set<string>();
    const gluedClipOwnerTrackIds = new Set<string>();
    const addedClipTrackIds = new Set<string>();

    for (const [index, call] of calls.entries()) {
        const result = bridgeToolCall({
            acceptsSidechainInput,
            call,
            context: prospectiveContext,
            index,
            markerSignatures,
            projectPunchRegion,
            sectionSignatures,
            sidechainRouteDeviceAdmissions,
            timelineEditPorts,
            yeastRacks,
            parseYeastArpPattern,
            isYeastScalarValue,
            mintYeastProcessorId,
        });
        if ('type' in result) {
            const actionClipTargetIds = getClipTargetIds(result);
            const actionClipTrackIds = [
                ...new Set([
                    ...actionClipTargetIds.flatMap((clipTargetId) => {
                        const trackId = findClip(context, clipTargetId)?.track.id;
                        return trackId ? [trackId] : [];
                    }),
                    ...getClipDestinationTrackIds(result),
                ]),
            ];
            const deviceTarget = getDeviceBatchTarget(result, context);
            const mutationKeysForAction = getMutationKeys(result, context, sectionSignatures);
            const clipLifecycleKind = getClipLifecycleKind(result);
            const consumesClips = clipLifecycleKind === 'remove' || clipLifecycleKind === 'glue';
            const automationPointLaneId = getAutomationPointLaneId(result);
            const automationTransformLaneId = getAutomationTransformLaneId(result);
            const automationMutationLaneId = automationPointLaneId ?? automationTransformLaneId;
            const movedAutomationLaneIds = getMovedClipAutomationLaneIds(result, context);
            const hasMoveAutomationConflict =
                movedAutomationLaneIds.some(
                    (laneId) => automationPointWriteLaneIds.has(laneId) || automationTransformLaneIds.has(laneId)
                ) ||
                (automationMutationLaneId !== null && movedClipAutomationLaneIds.has(automationMutationLaneId));
            const hasAutomationCollectionConflict =
                (automationPointLaneId !== null && automationTransformLaneIds.has(automationPointLaneId)) ||
                (automationTransformLaneId !== null && automationPointWriteLaneIds.has(automationTransformLaneId));
            const hasClipLifecycleConflict =
                (consumesClips && actionClipTargetIds.some((clipTargetId) => clipTargetIds.has(clipTargetId))) ||
                actionClipTargetIds.some((clipTargetId) => removedClipIds.has(clipTargetId));
            const hasClipTrackLifecycleConflict = actionClipTrackIds.some((trackId) => removedTrackIds.has(trackId));
            const hasClipLockConflict =
                (clipLifecycleKind === 'lock' &&
                    actionClipTargetIds.some((clipTargetId) => clipTargetIds.has(clipTargetId))) ||
                actionClipTargetIds.some((clipTargetId) => lockClipTargetIds.has(clipTargetId));
            const conflictingMutationKey = mutationKeysForAction.find((mutationKey) => mutationKeys.has(mutationKey));
            const hasMutationConflict = conflictingMutationKey !== undefined;
            const hasRippleCouplingConflict =
                (clipLifecycleKind === 'remove' && actionClipTrackIds.some((trackId) => clipTrackIds.has(trackId))) ||
                actionClipTrackIds.some((trackId) => removedClipTrackIds.has(trackId));
            const { addedClipTrackId, duplicatedClipId, duplicatedTrackId, gluedClipId, splitClipId } =
                getSplitDuplicateSubjects(result);
            const splitClipOwnerTrackId =
                splitClipId === null ? null : (findClip(context, splitClipId)?.track.id ?? null);
            const gluedClipOwnerTrackId =
                gluedClipId === null ? null : (findClip(context, gluedClipId)?.track.id ?? null);
            const hasSplitDuplicateConflict =
                (duplicatedClipId !== null && splitClipIds.has(duplicatedClipId)) ||
                (splitClipId !== null && duplicatedClipSourceIds.has(splitClipId));
            const hasSplitOwnerTrackDuplicateConflict =
                (duplicatedTrackId !== null && splitClipOwnerTrackIds.has(duplicatedTrackId)) ||
                (splitClipOwnerTrackId !== null && duplicatedTrackIds.has(splitClipOwnerTrackId));
            const hasAddClipTrackDuplicateConflict =
                (duplicatedTrackId !== null && addedClipTrackIds.has(duplicatedTrackId)) ||
                (addedClipTrackId !== null && duplicatedTrackIds.has(addedClipTrackId));
            const hasGlueOwnerTrackDuplicateConflict =
                (duplicatedTrackId !== null && gluedClipOwnerTrackIds.has(duplicatedTrackId)) ||
                (gluedClipOwnerTrackId !== null && duplicatedTrackIds.has(gluedClipOwnerTrackId));
            const hasDeviceLifecycleConflict =
                deviceTarget !== null &&
                ((deviceTarget.deviceId !== null &&
                    ((deviceTarget.kind === 'remove' && deviceTargetIds.has(deviceTarget.deviceId)) ||
                        removedDeviceIds.has(deviceTarget.deviceId))) ||
                    (deviceTarget.kind === 'add' && removedDeviceTrackIds.has(deviceTarget.trackId)) ||
                    (deviceTarget.kind === 'remove' &&
                        (addedDeviceTrackIds.has(deviceTarget.trackId) ||
                            removedDeviceTrackIds.has(deviceTarget.trackId))));
            if (hasMoveAutomationConflict) {
                rejections.push(
                    rejection(index, call.name, 'Provider batch mixes clip movement with automation point writes')
                );
                continue;
            }
            if (hasAutomationCollectionConflict) {
                const conflictingLaneId = automationPointLaneId ?? automationTransformLaneId;
                for (let actionIndex = actions.length - 1; actionIndex >= 0; actionIndex -= 1) {
                    const priorAction = actions[actionIndex];
                    if (!priorAction || conflictingLaneId === null) {
                        continue;
                    }
                    const priorPointLaneId = getAutomationPointLaneId(priorAction);
                    const priorTransformKey = getMutationKeys(priorAction, context, sectionSignatures).find((key) =>
                        key.startsWith('automation-lane-points:')
                    );
                    const priorTransformLaneId = priorTransformKey?.slice('automation-lane-points:'.length) ?? null;
                    if (priorPointLaneId === conflictingLaneId || priorTransformLaneId === conflictingLaneId) {
                        actions.splice(actionIndex, 1);
                    }
                }
                rejections.push(
                    rejection(index, call.name, 'Provider batch mixes point insertion with a whole-lane transform')
                );
                continue;
            }
            if (conflictingMutationKey?.startsWith('automation-lane-point:')) {
                for (let actionIndex = actions.length - 1; actionIndex >= 0; actionIndex -= 1) {
                    const priorAction = actions[actionIndex];
                    if (
                        priorAction &&
                        getMutationKeys(priorAction, context, sectionSignatures).includes(conflictingMutationKey)
                    ) {
                        actions.splice(actionIndex, 1);
                    }
                }
                rejections.push(
                    rejection(
                        index,
                        call.name,
                        `Provider batch contains conflicting writes to ${conflictingMutationKey}`
                    )
                );
                continue;
            }
            if (hasClipTrackLifecycleConflict) {
                rejections.push(
                    rejection(index, call.name, 'Provider batch mixes clip writes with removal of a target track')
                );
                continue;
            }
            if (hasClipLifecycleConflict || hasClipLockConflict || hasMutationConflict) {
                rejections.push(
                    rejection(index, call.name, 'Provider batch writes the same target field more than once')
                );
                continue;
            }
            if (hasRippleCouplingConflict) {
                rejections.push(
                    rejection(index, call.name, 'Provider batch writes ripple-coupled clips on the same track')
                );
                continue;
            }
            if (hasSplitDuplicateConflict) {
                rejections.push(
                    rejection(index, call.name, 'Provider batch mixes splitting and duplicating the same clip')
                );
                continue;
            }
            if (hasSplitOwnerTrackDuplicateConflict) {
                rejections.push(
                    rejection(
                        index,
                        call.name,
                        'Provider batch mixes splitting a clip with duplicating its owner track'
                    )
                );
                continue;
            }
            if (hasAddClipTrackDuplicateConflict) {
                rejections.push(
                    rejection(index, call.name, 'Provider batch mixes clip creation with duplicating its target track')
                );
                continue;
            }
            if (hasGlueOwnerTrackDuplicateConflict) {
                rejections.push(
                    rejection(index, call.name, 'Provider batch mixes gluing clips with duplicating their owner track')
                );
                continue;
            }
            if (hasDeviceLifecycleConflict) {
                rejections.push(
                    rejection(index, call.name, 'Provider batch mixes incompatible device lifecycle writes')
                );
                continue;
            }
            for (const mutationKey of mutationKeysForAction) {
                mutationKeys.add(mutationKey);
            }
            if (automationPointLaneId !== null) {
                automationPointWriteLaneIds.add(automationPointLaneId);
            }
            if (automationTransformLaneId !== null) {
                automationTransformLaneIds.add(automationTransformLaneId);
            }
            for (const laneId of movedAutomationLaneIds) {
                movedClipAutomationLaneIds.add(laneId);
            }
            if (splitClipId !== null) {
                splitClipIds.add(splitClipId);
            }
            if (splitClipOwnerTrackId !== null) {
                splitClipOwnerTrackIds.add(splitClipOwnerTrackId);
            }
            if (duplicatedClipId !== null) {
                duplicatedClipSourceIds.add(duplicatedClipId);
            }
            if (duplicatedTrackId !== null) {
                duplicatedTrackIds.add(duplicatedTrackId);
            }
            if (gluedClipOwnerTrackId !== null) {
                gluedClipOwnerTrackIds.add(gluedClipOwnerTrackId);
            }
            if (addedClipTrackId !== null) {
                addedClipTrackIds.add(addedClipTrackId);
            }
            for (const clipTargetId of actionClipTargetIds) {
                clipTargetIds.add(clipTargetId);
                if (consumesClips) {
                    removedClipIds.add(clipTargetId);
                }
                if (clipLifecycleKind === 'lock') {
                    lockClipTargetIds.add(clipTargetId);
                }
            }
            for (const clipTrackId of actionClipTrackIds) {
                clipTrackIds.add(clipTrackId);
                if (clipLifecycleKind === 'remove') {
                    removedClipTrackIds.add(clipTrackId);
                }
            }
            if (deviceTarget !== null) {
                if (deviceTarget.deviceId !== null) {
                    deviceTargetIds.add(deviceTarget.deviceId);
                    if (deviceTarget.kind === 'remove') {
                        removedDeviceIds.add(deviceTarget.deviceId);
                    }
                }
                if (deviceTarget.kind === 'add') {
                    addedDeviceTrackIds.add(deviceTarget.trackId);
                }
                if (deviceTarget.kind === 'remove') {
                    removedDeviceTrackIds.add(deviceTarget.trackId);
                }
            }
            actions.push(result);
            if (hasSidechainCall) {
                prospectiveContext = applyAcceptedRoutingAction(prospectiveContext, result, acceptsSidechainInput);
            }
        } else {
            rejections.push(result);
        }
    }

    if (hasInvalidatingSidechainLifecycleMutation(actions, context, acceptsSidechainInput)) {
        return {
            actions: [],
            rejections: [
                ...rejections,
                rejection(
                    0,
                    '<batch>',
                    'Provider batch invalidates a planned sidechain route through a lifecycle mutation'
                ),
            ],
        };
    }

    return { actions: canonicalizeLoopActionOrder(actions), rejections };
}
