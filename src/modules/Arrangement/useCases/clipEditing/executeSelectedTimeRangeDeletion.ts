import { getTrackState } from '../../repositories/track/getTrackState';
import {
    type ClipSatelliteEntry,
    type ClipSatelliteStateRestorePlan,
    createClipSatelliteTransitionPlan,
} from '../../stores/clipSatelliteState';
import { type AutomationLaneValue } from '../clip/readClipScopedAutomationLanes';
import { captureRetiredTakeLanes } from '../comping/captureRetiredTakeLanes';
import { restoreTakeReKeyTransitions } from '../comping/restoreTakeReKeyTransitions';
import { restoreTakesForClip } from '../comping/restoreTakesForClip';
import { createTakeLaneTransitionPlan } from '../timeOperations/createTakeLaneTransitionPlan';
import { prepareClipSatelliteStateRestore } from '../timeOperations/prepareClipSatelliteStateRestore';
import { type TimeOperationDependencies, timeOperationDependencies } from '../timeOperations/timeOperationDependencies';

import { planSelectedTimeRangeDeletion } from './planSelectedTimeRangeDeletion';
import { type PreparedHandle, selectedTimeRangeDeletionHandles } from './selectedTimeRangeDeletionHandles';
import {
    type ClipReplayIdentity,
    type ExecuteSelectedTimeRangeDeletionInput,
    type SelectedTimeRangeDeletionReplayPlan,
    selectedTimeRangeDeletionInput,
} from './selectedTimeRangeDeletionInput';
import { selectedTimeRangeDeletionReplayPlan } from './selectedTimeRangeDeletionReplayPlan';
import { prepareClipSplitSatellites } from './splitClipSatellites';

type AppliedSelectedTimeRangeDeletion = {
    status: 'applied';
    hasChanges: true;
    replayPlan: SelectedTimeRangeDeletionReplayPlan;
    inversePlan: Record<string, unknown>;
    undo: () => boolean;
};

type NoChangeSelectedTimeRangeDeletion = {
    status: 'no-change';
    hasChanges: false;
    replayPlan: SelectedTimeRangeDeletionReplayPlan;
    inversePlan: null;
};

type RejectedSelectedTimeRangeDeletion = {
    status: 'rejected';
    hasChanges: false;
    replayPlan: null;
    inversePlan: null;
};

type SelectedTimeRangeDeletionResult =
    AppliedSelectedTimeRangeDeletion | NoChangeSelectedTimeRangeDeletion | RejectedSelectedTimeRangeDeletion;

function rejectResult(): RejectedSelectedTimeRangeDeletion {
    return {
        status: 'rejected',
        hasChanges: false,
        replayPlan: null,
        inversePlan: null,
    };
}

export function executeSelectedTimeRangeDeletion(
    input: ExecuteSelectedTimeRangeDeletionInput
): SelectedTimeRangeDeletionResult {
    const validated = selectedTimeRangeDeletionInput.validateInput(input);
    if (!validated) {
        return rejectResult();
    }

    if (validated.operation.trackIds.length === 0) {
        const replayPlan = selectedTimeRangeDeletionReplayPlan.createEmptyReplayPlan(
            validated.operation,
            validated.suppliedReplayPlan
        );
        if (!replayPlan) {
            return rejectResult();
        }
        return {
            status: 'no-change',
            hasChanges: false,
            replayPlan,
            inversePlan: null,
        };
    }

    const trackState = getTrackState();
    if (!trackState) {
        return rejectResult();
    }
    const normalized = selectedTimeRangeDeletionInput.validateStore(trackState);
    if (!normalized) {
        return rejectResult();
    }
    const requestedOwners = selectedTimeRangeDeletionInput.resolveRequestedOwners(
        normalized,
        validated.operation.trackIds
    );
    if (
        !requestedOwners ||
        !selectedTimeRangeDeletionInput.validateComputedValues(requestedOwners, validated.operation)
    ) {
        return rejectResult();
    }

    const deps = timeOperationDependencies.read('executeSelectedTimeRangeDeletion');

    const requests = selectedTimeRangeDeletionReplayPlan.createClipIdentityRequests(normalized, validated.operation);
    const existingClipIds = selectedTimeRangeDeletionReplayPlan.collectExistingClipIds(normalized);
    let identities: readonly ClipReplayIdentity[];
    let suppliedReplayPlan: SelectedTimeRangeDeletionReplayPlan | null = null;
    if (validated.suppliedReplayPlan === undefined) {
        const allocated = selectedTimeRangeDeletionReplayPlan.allocateClipIdentities(requests, existingClipIds);
        if (!allocated) {
            return rejectResult();
        }
        identities = allocated;
    } else {
        if (
            !selectedTimeRangeDeletionReplayPlan.validateSuppliedReplayPlan(
                validated.suppliedReplayPlan,
                validated.operation,
                requests,
                existingClipIds
            )
        ) {
            return rejectResult();
        }
        suppliedReplayPlan = validated.suppliedReplayPlan;
        identities = suppliedReplayPlan.clips;
    }

    const local = planSelectedTimeRangeDeletion.prepareLocalState({
        state: trackState,
        normalized,
        requestedOwners,
        operation: validated.operation,
        identities,
    });
    if (!local) {
        return rejectResult();
    }

    // The right fragment of a clip the range splits inherits the source's
    // satellites, geometry-clamped — the same convention an ordinary split
    // follows (ledger #2108): the fragment is the same audio continuing, and
    // established DAWs keep clip expression data playing across a split
    // (Logic's region automation splits with the region; Pro Tools clip gain
    // and clip automation belong to the clip, so both halves keep them). The
    // left half keeps its id and its satellites untouched, so only the fresh
    // fragment id needs entries. Everything below reads the stores BEFORE any
    // handle applies.
    const fragmentSatelliteEntries: { expected: ClipSatelliteEntry; replacement: ClipSatelliteEntry }[] = [];
    const fragmentLaneCopies: AutomationLaneValue[] = [];
    for (const record of local.spanningClips) {
        const satellites = prepareClipSplitSatellites({
            clipId: record.sourceClipId,
            rightClipId: record.fragmentClipId,
            clipRelativeSplitBeats: record.clipRelativeSplitBeats,
            contentSplitBeats: record.contentSplitBeats,
            absoluteSplitBeats: record.absoluteSplitBeats,
        });
        const fragmentEntry = satellites.next[1]!;
        if (fragmentEntry.gainEnvelope !== null || fragmentEntry.warpState !== null) {
            fragmentSatelliteEntries.push({
                expected: { clipId: record.fragmentClipId, gainEnvelope: null, warpState: null },
                replacement: fragmentEntry,
            });
        }
        fragmentLaneCopies.push(...satellites.rightAutomationLanes);
    }

    let midiPreparationInput: Parameters<TimeOperationDependencies['prepareMidiGlobalTimeTransaction']>[0] = {
        operation: local.midiOperation,
        owners: planSelectedTimeRangeDeletion.createMidiOwners(normalized),
    };
    if (suppliedReplayPlan) {
        midiPreparationInput = {
            ...midiPreparationInput,
            replayPlan: suppliedReplayPlan.midi,
        };
    }
    const midiPreparation = deps.prepareMidiGlobalTimeTransaction(midiPreparationInput);
    if (midiPreparation.status !== 'ready') {
        return rejectResult();
    }

    // The clips this deletion removes take their satellites with them, inside
    // the same transaction, so undo restores every one of them. The split
    // fragments' inherited lanes join the same automation transaction, so the
    // inverse plan restores the store without them.
    const removedClipIds = local.midiOperation.removeClipIds;
    const automationPreparation = deps.prepareAutomationTimeOperation({
        operation: { type: 'delete', startBeat: validated.operation.startBeat, endBeat: validated.operation.endBeat },
        owners: planSelectedTimeRangeDeletion.createAutomationOwners(normalized),
        removedClipIds,
        clipLaneCopies: fragmentLaneCopies,
    });
    if (automationPreparation.status !== 'ready') {
        return rejectResult();
    }
    const baseSatellitePlan = createClipSatelliteTransitionPlan({ removedClipIds, migrations: [] });
    if (!baseSatellitePlan) {
        return rejectResult();
    }
    // Append the fragment legs after the retirement legs — both sides in the
    // same order, which is the shape `prepareClipSatelliteStateRestore`'s
    // validator requires. The expected side asserts the fresh fragment id is
    // bare; the replacement side writes what it inherited.
    const clipSatellitePlan: ClipSatelliteStateRestorePlan = {
        version: 1,
        expected: {
            version: 1,
            entries: [...baseSatellitePlan.expected.entries, ...fragmentSatelliteEntries.map((pair) => pair.expected)],
        },
        replacement: {
            version: 1,
            entries: [
                ...baseSatellitePlan.replacement.entries,
                ...fragmentSatelliteEntries.map((pair) => pair.replacement),
            ],
        },
    };
    const clipSatellitePreparation = prepareClipSatelliteStateRestore(clipSatellitePlan);
    if (clipSatellitePreparation.status !== 'ready') {
        return rejectResult();
    }

    let replayPlan: SelectedTimeRangeDeletionReplayPlan;
    if (suppliedReplayPlan) {
        if (midiPreparation.replayPlan !== suppliedReplayPlan.midi) {
            return rejectResult();
        }
        replayPlan = suppliedReplayPlan;
    } else {
        replayPlan = {
            version: 1,
            operation: validated.operation,
            clips: identities,
            midi: midiPreparation.replayPlan,
        };
    }

    const localHandle = selectedTimeRangeDeletionHandles.createLocalHandle({
        capturedState: trackState,
        nextState: local.trackState,
    });
    const midiHandle = selectedTimeRangeDeletionHandles.asMidiHandle(midiPreparation);
    const automationHandle = selectedTimeRangeDeletionHandles.asOwnerHandle('Automation', automationPreparation);
    const clipSatelliteHandle = selectedTimeRangeDeletionHandles.asOwnerHandle(
        'Clip satellites',
        clipSatellitePreparation
    );
    const handles: PreparedHandle[] = [];
    if (midiHandle.hasChanges) {
        handles.push(midiHandle);
    }
    if (automationHandle.hasChanges) {
        handles.push(automationHandle);
    }
    if (clipSatelliteHandle.hasChanges) {
        handles.push(clipSatelliteHandle);
    }
    if (localHandle.hasChanges) {
        handles.push(localHandle);
    }
    if (handles.length === 0) {
        return {
            status: 'no-change',
            hasChanges: false,
            replayPlan,
            inversePlan: null,
        };
    }

    // The clips this deletion removes take their takes and comp regions with
    // them (#4520), captured before any handle publishes so the undo closure
    // and the inverse plan restore exactly what the publish sweep retires.
    const retiredTakeLanes = captureRetiredTakeLanes(removedClipIds);
    // A clip the range trims or splits keeps its material, so its takes and
    // comp regions follow the surviving fragments instead of retiring (#4841) —
    // the other half of the same sweep.
    const reKeyedTakeLanes = planSelectedTimeRangeDeletion.captureSelectedRangeTakeReKeyTransitions({
        owners: requestedOwners,
        operation: validated.operation,
        nextTrackState: local.trackState,
        spanningClips: local.spanningClips,
        removedClipIds,
    });

    const inversePlan = selectedTimeRangeDeletionHandles.createCombinedInversePlan({
        expectedTrackState: local.trackState,
        replacementTrackState: trackState,
        midiPreparation,
        automationPreparation,
        clipSatellitePreparation: {
            hasChanges: clipSatellitePreparation.hasChanges,
            inversePlan: clipSatellitePreparation.hasChanges
                ? {
                      version: 1,
                      expected: clipSatellitePlan.replacement,
                      replacement: clipSatellitePlan.expected,
                  }
                : null,
        },
        takeLanes: createTakeLaneTransitionPlan(removedClipIds, retiredTakeLanes, reKeyedTakeLanes),
    });
    if (!inversePlan) {
        return rejectResult();
    }

    const applied = selectedTimeRangeDeletionHandles.publishHandles(handles, removedClipIds, reKeyedTakeLanes);
    if (!applied) {
        return rejectResult();
    }
    return {
        status: 'applied',
        hasChanges: true,
        replayPlan,
        inversePlan,
        undo: () => {
            const undone = selectedTimeRangeDeletionHandles.undoAppliedHandles(handles);
            // The capture above names exactly what the forward retired; put it
            // back only when the track-state undo actually landed, so a failed
            // undo cannot resurrect takes whose clips are still gone.
            if (undone) {
                restoreTakesForClip(retiredTakeLanes);
                restoreTakeReKeyTransitions(reKeyedTakeLanes);
            }
            return undone;
        },
    };
}
