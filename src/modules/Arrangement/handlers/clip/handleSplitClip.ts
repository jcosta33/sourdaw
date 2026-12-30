import { type CommandSourceProof } from '#/modules/CrdtDocument/events';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { midiClipSplitStateMatches } from '#/modules/MIDI/useCases';
import { readMusicalPositionAtBeat } from '#/modules/Transport/stores';
import { createHandler } from '#/utils/createHandler';
import {
    type AppAction,
    type HandlerMaterializationContext,
    type HandlerValidationContext,
} from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';
import { type TempoSourceClock } from '#/utils/tempoSourceClock';

import { type TakeReKeyLaneTransitionSnapshot } from '../../events/arrangementClipAppActions';
import { type RetiredTakeLaneSnapshot } from '../../events/arrangementClipStateSnapshots';
import { type ZeroCrossingPosition } from '../../services/snapSplitBeatToZeroCrossing';
import { clipSatelliteEntriesMatchSnapshot } from '../../stores/clipSatelliteState';
import { clipAutomationLaneTransitionMatchesStore } from '../../useCases/clip/clipAutomationLaneTransitionMatchesStore';
import { getNextAppActionClipId } from '../../useCases/clip/getNextAppActionClipId';
import { captureClipSplitSource } from '../../useCases/clipEditing/captureClipSplitSource';
import { prepareClipSplit } from '../../useCases/clipEditing/prepareClipSplit';
import { preparedClipSplits } from '../../useCases/clipEditing/preparedClipSplit';
import { projectClipReplayPrefix } from '../../useCases/clipEditing/projectClipReplayPrefix';
import { splitClip } from '../../useCases/clipEditing/splitClip';
import { projectTakeLaneSnapshots } from '../../useCases/comping/projectTakeLaneSnapshots';
import { reKeyedTakeLaneOwnersMatchStore } from '../../useCases/comping/reKeyedTakeLaneOwnersMatchStore';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { resolveZeroCrossingPosition } from '../../useCases/timelineInteractions/snapToZeroCrossing';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isSplitClipSessionEntry } from './validateClipEditSessionEntries';
import { admitWriteTargets, findWriteProtectionRefusal } from './writeProtection';

type SplitClipAction = Extract<AppAction, { type: 'splitClip' }>;

type PendingSplitDescription = {
    /**
     * The re-key capture the forward `execute()` fills in place (#5048) — read
     * back into the inverse/redo payloads, which share the same array.
     */
    reKeyedTakeLanes: TakeReKeyLaneTransitionSnapshot[];
    splitSourceProof?: CommandSourceProof;
};

// Keyed by action so concurrent splits cannot cross, mirroring the Delete Time
// handler: `execute()` mutates the very array `describe()` already put on the
// undo entry, which is how `executeAppAction` — reading the description only
// after execution completes — ends up with the real capture.
const pendingDescriptions = new WeakMap<object, PendingSplitDescription>();
const preparedSourceClocks = new WeakMap<object, TempoSourceClock>();
const preparedSourceRoots = new WeakMap<object, string>();

function recordedReplayContext(context?: HandlerMaterializationContext) {
    return context?.replaysRecordedHistory === true ? { replaysRecordedHistory: true } : undefined;
}

function prepareAction(action: SplitClipAction, context?: HandlerMaterializationContext) {
    const captured = preparedClipSplits.get(action);
    if (captured) {
        return captured;
    }
    const rightClipId = action.payload.rightClipId ?? getNextAppActionClipId();
    action.payload.rightClipId = rightClipId;
    const replayContext = recordedReplayContext(context);
    const prefix = projectClipReplayPrefix(
        context?.preparedPrefix ?? context?.actions.slice(0, context.actionIndex),
        undefined,
        replayContext
    );
    if (!prefix?.tracks) {
        return null;
    }
    let admittedSplitPosition: ZeroCrossingPosition | undefined;
    if (action.payload.resolvedBeat === undefined) {
        const admission = projectClipReplayPrefix();
        const clip = prefix.tracks.flatMap((track) => track.clips).find((clip) => clip.id === action.payload.clipId);
        if (!admission || !clip) {
            return null;
        }
        const position = resolveZeroCrossingPosition(clip, action.payload.beat, admission.timeline);
        // A preceding tempo write changes source placement, not the admitted split geometry.
        admittedSplitPosition = valuesEqual(admission.clock, prefix.clock) ? position : { beat: position.beat };
    }
    const plan = prepareClipSplit({
        clipId: action.payload.clipId,
        splitBeat: action.payload.beat,
        rightClipId,
        resolvedSplitBeat: action.payload.resolvedBeat,
        admittedSplitPosition,
        targetNoteIds: action.payload.targetNoteIds,
        owners: {
            tracks: prefix.tracks,
            takeLanes: prefix.takeLanes,
            automationLanes: prefix.lanes,
            timeline: prefix.timeline,
        },
    });
    if (plan && action.payload.targetNoteIds === undefined) {
        action.payload.targetNoteIds = plan.targetNoteIds;
    }
    if (plan && action.payload.resolvedBeat === undefined) {
        action.payload.resolvedBeat = plan.next.leftClip.endBeat;
    }
    if (plan) {
        preparedClipSplits.set(action, structuredClone(plan));
        preparedSourceClocks.set(action, structuredClone(prefix.clock));
        preparedSourceRoots.set(action, captureProjectRootIdentity());
    }
    return plan;
}

function capturePreparedSplitSource(
    action: SplitClipAction,
    plan: ReturnType<typeof preparedClipSplits.get>,
    pending: PendingSplitDescription | undefined,
    context: HandlerValidationContext | undefined
) {
    const clock = preparedSourceClocks.get(action);
    const audio = plan?.previous.leftClip.type === 'audio';
    let source: ReturnType<typeof captureClipSplitSource> = null;
    if (
        audio &&
        clock &&
        preparedSourceRoots.get(action) === captureProjectRootIdentity() &&
        pending?.splitSourceProof
    ) {
        source = captureClipSplitSource({
            plan,
            clock,
            undoEntryId: context?.undoEntryId,
            reference: pending.splitSourceProof,
            priorActions: context?.actions.slice(0, context.actionIndex) ?? [],
            replayContext: context,
        });
    }
    return source;
}

function isPreparedSplitValid(action: SplitClipAction, context: HandlerValidationContext): boolean {
    const plan = prepareAction(action, context);
    const prefix = projectClipReplayPrefix(context.actions.slice(0, context.actionIndex), undefined, context);
    if (!plan || !prefix?.tracks) {
        return false;
    }
    const owner = prefix.clips.find((candidate) => candidate.clip.id === action.payload.clipId);
    return (
        owner?.owningTrackId === plan.previous.trackId &&
        valuesEqual(owner.clip, plan.previous.leftClip) &&
        !prefix.clips.some((candidate) => candidate.clip.id === plan.rightClipId) &&
        reKeyedTakeLaneOwnersMatchStore(plan.takeReKeyTransitions ?? [], 'apply', [], prefix.takeLanes) &&
        (plan.sourceTakeLanes === undefined ||
            valuesEqual(
                projectTakeLaneSnapshots(prefix.takeLanes.filter((lane) => lane.trackId === plan.previous.trackId)),
                projectTakeLaneSnapshots(plan.sourceTakeLanes)
            ))
    );
}

function findRefusal(action: SplitClipAction, context?: HandlerValidationContext): string | null {
    const writeProtectionRefusal = findWriteProtectionRefusal({ clipIds: [action.payload.clipId] });
    if (writeProtectionRefusal !== null) {
        return writeProtectionRefusal;
    }
    if (!context) {
        return null;
    }
    return isPreparedSplitValid(action, context) ? null : `Cannot split clip "${action.payload.clipId}"`;
}

function midiSplitPlanOwnersMatch(
    plan: NonNullable<ReturnType<typeof preparedClipSplits.get>>,
    clipId: string
): boolean {
    const satellitesMatch =
        plan.previous.clipSatellites === undefined || clipSatelliteEntriesMatchSnapshot(plan.previous.clipSatellites);
    const lanesMatch =
        plan.previous.clipAutomationLanes === undefined ||
        clipAutomationLaneTransitionMatchesStore(
            [plan.rightClipId],
            plan.previous.clipAutomationLanes,
            plan.next.clipAutomationLanes ?? []
        );
    return (
        reKeyedTakeLaneOwnersMatchStore(plan.takeReKeyTransitions ?? [], 'apply') &&
        midiClipSplitStateMatches({
            sourceClipId: clipId,
            rightClipId: plan.rightClipId,
            expectedSource: plan.previous.sourceMidi,
            expectedRight: plan.previous.rightMidi,
            replacementSource: plan.next.sourceMidi,
            replacementRight: plan.next.rightMidi,
        }) &&
        satellitesMatch &&
        lanesMatch
    );
}

function midiReplannedMatches(
    action: SplitClipAction,
    plan: NonNullable<ReturnType<typeof preparedClipSplits.get>>
): boolean {
    const livePlan = prepareClipSplit({
        clipId: action.payload.clipId,
        splitBeat: action.payload.beat,
        rightClipId: plan.rightClipId,
        resolvedSplitBeat: action.payload.resolvedBeat,
        targetNoteIds: action.payload.targetNoteIds,
    });
    return (
        livePlan !== null &&
        valuesEqual(livePlan.previous, plan.previous) &&
        valuesEqual(livePlan.next, plan.next) &&
        valuesEqual(livePlan.takeReKeyTransitions, plan.takeReKeyTransitions)
    );
}

function midiSplitPlanMatchesLiveState(
    action: SplitClipAction,
    plan: NonNullable<ReturnType<typeof preparedClipSplits.get>>
): boolean {
    const clipId = action.payload.clipId;
    const tracks = getTrackStoreState()?.tracks ?? [];
    const ownerTrack = tracks.find((track) => track.id === plan.previous.trackId);
    const ownerClip = ownerTrack?.clips.find((candidate) => candidate.id === clipId);
    const rightClipExists = tracks.some((track) => track.clips.some((clip) => clip.id === plan.rightClipId));
    return (
        ownerClip !== undefined &&
        valuesEqual(ownerClip, plan.previous.leftClip) &&
        !rightClipExists &&
        midiSplitPlanOwnersMatch(plan, clipId) &&
        midiReplannedMatches(action, plan)
    );
}

export const handleSplitClip = createHandler<'splitClip'>({
    admitForwardDispatch: admitWriteTargets((action: SplitClipAction) => ({ clipIds: [action.payload.clipId] })),
    canReportConflict: true,
    validateSessionEntry: (entry) => {
        if (!isSplitClipSessionEntry(entry)) {
            return false;
        }
        // The undo leg fills this owner capture after a later take lands on the
        // right fragment. JSON separates the paired arrays, so restore their
        // shared identity after validating both captures before replay.
        if (
            entry.inverseAction?.type === 'restoreClipSplitState' &&
            entry.redoAction?.type === 'restoreClipSplitState'
        ) {
            const inverse = entry.inverseAction.payload;
            // Legacy history has no placement witness until a real Undo sees
            // the right fragment. Do not infer peers from its stale index.
            const order = inverse.expected.rightClipOrder ?? [];
            inverse.expected = { ...inverse.expected, rightClipOrder: order };
            inverse.replacement = { ...inverse.replacement, rightClipOrder: order };
            entry.redoAction.payload.expected = inverse.replacement;
            entry.redoAction.payload.replacement = inverse.expected;
            entry.redoAction.payload.retiredTakeLanes = entry.inverseAction.payload.retiredTakeLanes;
            entry.redoAction.payload.retiredTakeSourceProof = entry.inverseAction.payload.retiredTakeSourceProof;
            entry.redoAction.payload.reKeyedTakeLanes = entry.inverseAction.payload.reKeyedTakeLanes;
            if (inverse.splitSourceProof !== undefined) {
                entry.redoAction.payload.splitSourceProof = inverse.splitSourceProof;
            }
        }
        return true;
    },
    validate: (action, context) => findRefusal(action, context) === null,
    validationRefusalReason: findRefusal,
    materializeCommandArgumentsAt: 'admission',
    materializeCommandArguments: (action, context) => {
        prepareAction(action, context);
    },
    execute: (action, context) => {
        const plan = preparedClipSplits.get(action);
        const pending = pendingDescriptions.get(action);
        const audio = plan?.previous.leftClip.type === 'audio';
        const source = capturePreparedSplitSource(action, plan, pending, context);
        if (audio && !source) {
            return { status: 'conflict' };
        }
        if (plan && !audio && !midiSplitPlanMatchesLiveState(action, plan)) {
            return { status: 'conflict' };
        }
        try {
            const written =
                splitClip(
                    action.payload.clipId,
                    action.payload.beat,
                    action.payload.rightClipId,
                    action.payload.targetNoteIds,
                    action.payload.resolvedBeat,
                    { reKeyedTakeLanes: pending?.reKeyedTakeLanes, prepared: plan }
                ) !== null;
            if (!written || (source && !source.captureWrittenState())) {
                source?.validation.release();
                if (source || plan !== undefined) {
                    return { status: 'conflict' };
                }
                return toHandlerExecutionResult(written);
            }
            if (source) {
                return { status: 'written', commitValidation: source.validation };
            }
            return toHandlerExecutionResult(written);
        } catch (error) {
            source?.validation.release();
            throw error;
        }
    },
    describe: (action, context) => {
        const plan = prepareAction(action, context);
        if (!plan) {
            return { label: 'Split clip', inverseAction: null };
        }
        // History may refresh its own captures during replay. It never owns the
        // private admitted plan the forward source guard and execution consume.
        const snapshots = structuredClone({ previous: plan.previous, next: plan.next });
        const actualBeat = plan.next.leftClip.endBeat;
        const label = `Split clip "${plan.previous.leftClip.name}" at ${readMusicalPositionAtBeat({ beat: actualBeat })}`;
        // Filled in place by the undo leg's `execute()` and read by the redo:
        // a take naming the right half can land after the split, so only the
        // undo can capture what filtering the right clip out retires.
        const retiredTakeLanes: RetiredTakeLaneSnapshot[] = [];
        const retiredTakeSourceProof = { changeHash: '', memberId: '' };
        // Filled in place by the forward `execute()` and read by both legs: the
        // split's inverse is a snapshot restore, so only this capture carries
        // the pre-split take/comp-region facets the undo must put back (#5048).
        const reKeyedTakeLanes: TakeReKeyLaneTransitionSnapshot[] = [];
        const splitSourceProof = plan.previous.leftClip.type === 'audio' ? { changeHash: '', memberId: '' } : undefined;
        pendingDescriptions.set(action, { reKeyedTakeLanes, splitSourceProof });
        const inverseAction: Extract<AppAction, { type: 'restoreClipSplitState' }> = {
            type: 'restoreClipSplitState',
            payload: {
                clipId: action.payload.clipId,
                rightClipId: plan.rightClipId,
                expected: snapshots.next,
                replacement: snapshots.previous,
                retiredTakeLanes,
                retiredTakeSourceProof,
                reKeyedTakeLanes,
            },
        };
        const redoAction: Extract<AppAction, { type: 'restoreClipSplitState' }> = {
            type: 'restoreClipSplitState',
            payload: {
                clipId: action.payload.clipId,
                rightClipId: plan.rightClipId,
                expected: snapshots.previous,
                replacement: snapshots.next,
                retiredTakeLanes,
                retiredTakeSourceProof,
                reKeyedTakeLanes,
            },
        };
        if (splitSourceProof) {
            inverseAction.payload.splitSourceProof = splitSourceProof;
            redoAction.payload.splitSourceProof = splitSourceProof;
        }
        return { label, inverseAction, redoAction };
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
