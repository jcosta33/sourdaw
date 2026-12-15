import { isExactAutomationLaneSnapshots, isExactClipAutomationMoveSnapshots } from '#/modules/Automation/useCases';
import { decodeMidiClipDataSnapshots, isExactMidiClipDataActionSnapshot } from '#/modules/MIDI/useCases';
import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type TakeReKeyLaneTransitionSnapshot } from '../../events/arrangementClipAppActions';
import { isExactClipSnapshot as isClipSnapshot } from '../../stores/isExactClipSnapshot';
import { clipSplitSource } from '../../useCases/clipEditing/clipSplitSource';
import { isClipRestoreOrderSnapshot } from '../../useCases/clipEditing/isClipRestoreOrderSnapshot';
import { projectClipSplitSourceWindow } from '../../useCases/clipEditing/projectClipSplitSourceWindow';
import { retiredTakeSourceMatches } from '../../useCases/comping/retiredTakeSourceMatches';
import { clipSatelliteStateCodec } from '../../useCases/timeOperations/clipSatelliteStateCodec';
import { isReKeyLaneTransition } from '../../useCases/timeOperations/isReKeyLaneTransition';
import { timeOperationRestorePlan } from '../../useCases/timeOperations/prepareTimeOperationStateRestore';
import { reverseRestorePlan } from '../../useCases/timeOperations/reverseRestorePlan';
import { timeOperationStateCodec } from '../../useCases/timeOperations/timeOperationStateCodec';
import { isRetiredTakeLanes } from '../isRetiredTakeLanes';

import { hasFiniteNumbers } from './hasFiniteNumbers';
import { isClipSplitOrderSnapshot } from './isClipSplitOrderSnapshot';
import { isRemoveClipSessionPayload } from './isRemoveClipSessionPayload';
import { splitLeftSourceMatches } from './splitLeftSourceMatches';

import type { Clip } from '../../stores/trackStore';
import type { undoRippleDelete } from '../../useCases/rippleDelete/undoRippleDelete';

function optionalField(value: Record<string, unknown>, key: string, accepts: (field: unknown) => boolean): boolean {
    return !Object.hasOwn(value, key) || value[key] === undefined || accepts(value[key]);
}

function isRippleDeleteShift(
    value: unknown,
    removedClipId: string,
    trackId: string,
    removed: { startBeat: number; endBeat: number }
): boolean {
    return (
        isRecord(value) &&
        typeof value.clipId === 'string' &&
        value.clipId.length > 0 &&
        value.clipId !== removedClipId &&
        typeof value.origStartBeat === 'number' &&
        Number.isFinite(value.origStartBeat) &&
        typeof value.origEndBeat === 'number' &&
        Number.isFinite(value.origEndBeat) &&
        value.origEndBeat > value.origStartBeat &&
        typeof value.automationDelta === 'number' &&
        Number.isFinite(value.automationDelta) &&
        value.origStartBeat >= removed.endBeat &&
        value.automationDelta === -(removed.endBeat - removed.startBeat) &&
        optionalField(
            value,
            'expectedAutomationLanes',
            (lanes) => isExactClipAutomationMoveSnapshots(lanes) && lanes.every((lane) => lane.trackId === trackId)
        ) &&
        Object.keys(value).every((key) =>
            ['clipId', 'origStartBeat', 'origEndBeat', 'automationDelta', 'expectedAutomationLanes'].includes(key)
        )
    );
}

function isRippleDeleteCapture(value: unknown, clipSnapshot: unknown, clipId: string, trackId: string): boolean {
    if (
        !isRecord(value) ||
        !isRecord(clipSnapshot) ||
        typeof clipSnapshot.startBeat !== 'number' ||
        typeof clipSnapshot.endBeat !== 'number'
    ) {
        return false;
    }
    const removedBounds = { startBeat: clipSnapshot.startBeat, endBeat: clipSnapshot.endBeat };
    const satellites = clipSatelliteStateCodec.decodeEntries(value.clipSatellites);
    return (
        Array.isArray(value.removedClips) &&
        value.removedClips.length === 1 &&
        valuesEqual(value.removedClips[0], clipSnapshot) &&
        Array.isArray(value.shiftedClips) &&
        value.shiftedClips.every((shift) => isRippleDeleteShift(shift, clipId, trackId, removedBounds)) &&
        new Set(value.shiftedClips.map((shift) => (isRecord(shift) ? shift.clipId : undefined))).size ===
            value.shiftedClips.length &&
        satellites !== null &&
        satellites.every((entry) => entry.clipId === clipId) &&
        isExactAutomationLaneSnapshots(value.clipAutomationLanes) &&
        value.clipAutomationLanes.every((lane) => lane.clipId === clipId && lane.trackId === trackId)
    );
}

type RestoreClipPayload = Extract<AppAction, { type: 'restoreClip' }>['payload'];
type ValidatedRestoreClipPayload = Omit<RestoreClipPayload, 'clipSnapshot' | 'ripplePlan'> & {
    clipSnapshot: Clip;
    ripplePlan: Omit<Parameters<typeof undoRippleDelete>[0], 'trackId' | 'retiredTakeLanes'> | null;
};

export function isRestoreClipSessionPayload(value: unknown): value is ValidatedRestoreClipPayload {
    if (!isRecord(value) || typeof value.clipId !== 'string' || typeof value.trackId !== 'string') {
        return false;
    }
    return (
        value.clipId.length > 0 &&
        value.trackId.length > 0 &&
        isClipRestoreOrderSnapshot(value) &&
        isClipSnapshot(value.clipSnapshot, value.clipId, value.trackId) &&
        (value.ripplePlan === null ||
            isRippleDeleteCapture(value.ripplePlan, value.clipSnapshot, value.clipId, value.trackId)) &&
        (!Object.hasOwn(value, 'retiredTakeLanes') ||
            // A move retains the recording lane on its original track. Removal
            // captures takes by clip identity, not by the clip's current host.
            isRetiredTakeLanes(value.retiredTakeLanes, value.clipId)) &&
        ['midiNotesSnapshot', 'midiCcSnapshot', 'midiPitchBendSnapshot'].every((key) => Object.hasOwn(value, key)) &&
        decodeMidiClipDataSnapshots({
            notesSnapshot: value.midiNotesSnapshot,
            controlChangeSnapshot: value.midiCcSnapshot,
            pitchBendSnapshot: value.midiPitchBendSnapshot,
        }) !== null &&
        hasFiniteNumbers(value)
    );
}

function removalSourceMatches(inverse: RestoreClipPayload, clipId: string, undoEntryId: string | undefined): boolean {
    return retiredTakeSourceMatches(
        'removeClip',
        inverse.ripplePlan?.removedClips.map((clip) => clip.id) ?? [clipId],
        inverse.retiredTakeLanes ?? [],
        inverse.retiredTakeSourceProof,
        undoEntryId
    );
}

export function isRemoveClipSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'removeClip' || entry.inverseAction?.type !== 'restoreClip') {
        return false;
    }
    const shiftedClips = entry.inverseAction.payload.ripplePlan?.shiftedClips ?? [];
    return (
        isRemoveClipSessionPayload(entry.action.payload) &&
        entry.action.payload.clipId === entry.inverseAction.payload.clipId &&
        isRestoreClipSessionPayload(entry.inverseAction.payload) &&
        removalSourceMatches(entry.inverseAction.payload, entry.action.payload.clipId, entry.id) &&
        (shiftedClips.length === 0 ||
            (entry.action.payload.ripple !== false &&
                (entry.redoAction?.type !== 'removeClip' || entry.redoAction.payload.ripple !== false))) &&
        (!entry.redoAction ||
            (entry.redoAction.type === 'removeClip' &&
                isRemoveClipSessionPayload(entry.redoAction.payload) &&
                entry.redoAction.payload.clipId === entry.action.payload.clipId &&
                (entry.action.payload.ripple === undefined ||
                    entry.redoAction.payload.ripple === entry.action.payload.ripple)))
    );
}

function isSplitSnapshot(value: unknown, clipId: string, rightClipId: string): value is { trackId: string } {
    return (
        isRecord(value) &&
        typeof value.trackId === 'string' &&
        value.trackId.length > 0 &&
        isClipSnapshot(value.leftClip, clipId, value.trackId) &&
        (value.rightClip === null || isClipSnapshot(value.rightClip, rightClipId, value.trackId)) &&
        typeof value.rightClipIndex === 'number' &&
        Number.isSafeInteger(value.rightClipIndex) &&
        value.rightClipIndex >= 0 &&
        optionalField(
            value,
            'audioSourceTempoAtStart',
            (tempo) => typeof tempo === 'number' && Number.isFinite(tempo) && tempo > 0
        ) &&
        isClipSplitOrderSnapshot(value.rightClipOrder, clipId, rightClipId) &&
        isExactMidiClipDataActionSnapshot(value.sourceMidi) &&
        isExactMidiClipDataActionSnapshot(value.rightMidi) &&
        hasFiniteNumbers(value)
    );
}

function splitSnapshotCaptureOwnersMatch(value: Record<string, unknown>, clipId: string, rightClipId: string): boolean {
    if (
        !isRecord(value.leftClip) ||
        value.leftClip.id !== clipId ||
        value.leftClip.trackId !== value.trackId ||
        (value.rightClip !== null &&
            (!isRecord(value.rightClip) ||
                value.rightClip.id !== rightClipId ||
                value.rightClip.trackId !== value.trackId))
    ) {
        return false;
    }
    if (value.clipAutomationLanes !== undefined) {
        if (
            !isExactAutomationLaneSnapshots(value.clipAutomationLanes) ||
            !value.clipAutomationLanes.every((lane) => lane.clipId === rightClipId && lane.trackId === value.trackId)
        ) {
            return false;
        }
    }
    if (value.clipSatellites === undefined) {
        return true;
    }
    const satellites = clipSatelliteStateCodec.decodeEntries(value.clipSatellites);
    return (
        satellites !== null &&
        satellites.every(
            (entry) =>
                (entry.clipId === clipId || entry.clipId === rightClipId) &&
                (value.rightClip !== null ||
                    entry.clipId !== rightClipId ||
                    (entry.gainEnvelope === null && entry.warpState === null))
        )
    );
}

function splitRightSourceMatches(
    clipId: string,
    expected: Record<string, unknown>,
    replacement: Record<string, unknown>
): boolean {
    const whole = expected.rightClip === null ? expected : replacement;
    const split = expected.rightClip === null ? replacement : expected;
    if (
        typeof whole.trackId !== 'string' ||
        !isClipSnapshot(whole.leftClip, clipId, whole.trackId) ||
        !isRecord(split.leftClip) ||
        typeof split.leftClip.endBeat !== 'number' ||
        !isRecord(split.rightClip)
    ) {
        return false;
    }
    const projected = projectClipSplitSourceWindow(whole.leftClip, split.leftClip.endBeat);
    const fields = ['audioOffsetBeats', 'midiOffsetBeats', 'loopOriginBeat', 'loopLength'];
    const pick = (clip: Record<string, unknown>, keys: readonly string[]) =>
        Object.fromEntries(keys.filter((key) => clip[key] !== undefined).map((key) => [key, clip[key]]));
    const inherited = [
        'type',
        'audioBufferId',
        'fileId',
        'assetHash',
        'stretchMode',
        'stretchRatio',
        'loopEnabled',
        'parentClipId',
        'isLinkedInstance',
    ];
    return (
        valuesEqual(pick(split.rightClip, fields), pick(projected, fields)) &&
        valuesEqual(pick(split.rightClip, inherited), pick(whole.leftClip, inherited))
    );
}

/** Capture ownership is structural; live owner freshness is checked at replay. */
export function clipSplitCaptureOwnersMatch(value: unknown): boolean {
    return (
        isRecord(value) &&
        typeof value.clipId === 'string' &&
        typeof value.rightClipId === 'string' &&
        isRecord(value.expected) &&
        isRecord(value.replacement) &&
        value.expected.trackId === value.replacement.trackId &&
        Object.hasOwn(value.expected, 'clipSatellites') === Object.hasOwn(value.replacement, 'clipSatellites') &&
        Object.hasOwn(value.expected, 'clipAutomationLanes') ===
            Object.hasOwn(value.replacement, 'clipAutomationLanes') &&
        (value.expected.clipSatellites === undefined) === (value.replacement.clipSatellites === undefined) &&
        (value.expected.clipAutomationLanes === undefined) === (value.replacement.clipAutomationLanes === undefined) &&
        typeof value.expected.trackId === 'string' &&
        splitSnapshotCaptureOwnersMatch(value.expected, value.clipId, value.rightClipId) &&
        splitSnapshotCaptureOwnersMatch(value.replacement, value.clipId, value.rightClipId) &&
        splitLeftSourceMatches(value.expected, value.replacement) &&
        isSplitTakeReKeyCapture(value.reKeyedTakeLanes, value.expected.trackId, value.clipId, value.rightClipId)
    );
}

function foreignTakesUnchanged(
    takes: ReadonlyArray<TakeReKeyLaneTransitionSnapshot['takesBefore'][number]>,
    otherTakes: ReadonlyArray<TakeReKeyLaneTransitionSnapshot['takesAfter'][number]>,
    clipId: string,
    rightClipId: string
): boolean {
    return takes.every(
        (take) =>
            take.clipId === clipId ||
            take.clipId === rightClipId ||
            valuesEqual(
                take,
                otherTakes.find((other) => other.id === take.id)
            )
    );
}

function foreignRegionsUnchanged(
    regions: ReadonlyArray<TakeReKeyLaneTransitionSnapshot['regionsBefore'][number]>,
    otherRegions: ReadonlyArray<TakeReKeyLaneTransitionSnapshot['regionsAfter'][number]>,
    takes: ReadonlyArray<TakeReKeyLaneTransitionSnapshot['takesBefore'][number]>,
    clipId: string,
    rightClipId: string
): boolean {
    return regions.every((region) => {
        const take = takes.find((candidate) => candidate.id === region.takeId);
        return (
            take?.clipId === clipId ||
            take?.clipId === rightClipId ||
            otherRegions.some((other) => valuesEqual(region, other))
        );
    });
}

function isSplitTakeReKeyCapture(value: unknown, trackId: string, clipId: string, rightClipId: string): boolean {
    if (value === undefined) {
        return true;
    }
    if (!Array.isArray(value) || !value.every(isReKeyLaneTransition)) {
        return false;
    }
    const laneIds = new Set<string>();
    for (const transition of value) {
        if (transition.trackId !== trackId || laneIds.has(transition.laneId)) {
            return false;
        }
        laneIds.add(transition.laneId);
        const foreignBefore = (transition.baseGapAudioSourcesBefore ?? []).filter(
            (tile) => tile.clipId !== clipId && tile.clipId !== rightClipId
        );
        const foreignAfter = (transition.baseGapAudioSourcesAfter ?? []).filter(
            (tile) => tile.clipId !== clipId && tile.clipId !== rightClipId
        );
        if (
            !valuesEqual(foreignBefore, foreignAfter) ||
            !foreignTakesUnchanged(transition.takesBefore, transition.takesAfter, clipId, rightClipId) ||
            !foreignTakesUnchanged(transition.takesAfter, transition.takesBefore, clipId, rightClipId) ||
            !foreignRegionsUnchanged(
                transition.regionsBefore,
                transition.regionsAfter,
                transition.takesBefore,
                clipId,
                rightClipId
            ) ||
            !foreignRegionsUnchanged(
                transition.regionsAfter,
                transition.regionsBefore,
                transition.takesAfter,
                clipId,
                rightClipId
            )
        ) {
            return false;
        }
    }
    return true;
}

export function isRestoreClipSplitSessionPayload(value: unknown): boolean {
    return (
        isRecord(value) &&
        typeof value.clipId === 'string' &&
        value.clipId.length > 0 &&
        typeof value.rightClipId === 'string' &&
        value.rightClipId.length > 0 &&
        value.rightClipId !== value.clipId &&
        isSplitSnapshot(value.expected, value.clipId, value.rightClipId) &&
        isSplitSnapshot(value.replacement, value.clipId, value.rightClipId) &&
        clipSplitCaptureOwnersMatch(value) &&
        (value.retiredTakeLanes === undefined ||
            (isRetiredTakeLanes(value.retiredTakeLanes, value.rightClipId, value.expected.trackId) &&
                isRetiredTakeLanes(value.retiredTakeLanes, value.rightClipId, value.replacement.trackId)))
    );
}

function splitReplaySnapshotsMatch(
    inverse: Extract<AppAction, { type: 'restoreClipSplitState' }>['payload'],
    redo: Extract<AppAction, { type: 'restoreClipSplitState' }>['payload']
): boolean {
    return (
        valuesEqual(inverse.expected.rightClipOrder, inverse.replacement.rightClipOrder) &&
        valuesEqual(inverse.expected, redo.replacement) &&
        valuesEqual(inverse.replacement, redo.expected) &&
        valuesEqual(inverse.retiredTakeLanes, redo.retiredTakeLanes) &&
        valuesEqual(inverse.retiredTakeSourceProof, redo.retiredTakeSourceProof) &&
        valuesEqual(inverse.splitSourceProof, redo.splitSourceProof) &&
        valuesEqual(inverse.reKeyedTakeLanes, redo.reKeyedTakeLanes)
    );
}

function splitResolvedBeatMatches(
    action: Extract<AppAction, { type: 'splitClip' }>['payload'],
    inverse: Extract<AppAction, { type: 'restoreClipSplitState' }>['payload']
): boolean {
    return (
        typeof action.resolvedBeat === 'number' &&
        Number.isFinite(action.resolvedBeat) &&
        inverse.expected.rightClip !== null &&
        inverse.replacement.rightClip === null &&
        inverse.expected.leftClip.endBeat === action.resolvedBeat &&
        inverse.expected.rightClip.startBeat === action.resolvedBeat &&
        inverse.replacement.leftClip.startBeat < action.resolvedBeat &&
        inverse.replacement.leftClip.endBeat > action.resolvedBeat
    );
}

function savedSplitSourceMatches(
    entryId: string | undefined,
    inverse: Extract<AppAction, { type: 'restoreClipSplitState' }>['payload'],
    redo: Extract<AppAction, { type: 'restoreClipSplitState' }>['payload']
): boolean {
    const whole = inverse.replacement;
    const split = inverse.expected;
    const snapshots = [inverse.expected, inverse.replacement, redo.expected, redo.replacement];
    const canonical = [
        'audioOffsetSeconds',
        'audioUnwrappedOffsetSeconds',
        'audioLoopStartSeconds',
        'audioLoopPassEntrySeconds',
        'audioLoopPassOriginBeat',
    ];
    const modern =
        Object.hasOwn(inverse, 'splitSourceProof') ||
        Object.hasOwn(redo, 'splitSourceProof') ||
        snapshots.some(
            (snapshot) =>
                Object.hasOwn(snapshot, 'audioSourceTempoAtStart') ||
                [snapshot.leftClip, snapshot.rightClip].some(
                    (clip) => clip && canonical.some((key) => Object.hasOwn(clip, key))
                )
        );
    if (modern) {
        return (
            whole.leftClip.type === 'audio' &&
            valuesEqual(inverse.splitSourceProof, redo.splitSourceProof) &&
            clipSplitSource.matches(entryId, whole, split, inverse.reKeyedTakeLanes ?? [], inverse.splitSourceProof)
        );
    }
    // Shipped wholly beat-only history keeps its independent original producer
    // law. Complete removal of every modern marker is the declared legacy
    // ambiguity; this branch does not authenticate an unknown event's origin.
    return splitRightSourceMatches(inverse.clipId, split, whole);
}

export function isSplitClipSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'splitClip' ||
        entry.inverseAction?.type !== 'restoreClipSplitState' ||
        entry.redoAction?.type !== 'restoreClipSplitState'
    ) {
        return false;
    }
    const action = entry.action.payload;
    const inverse = entry.inverseAction.payload;
    const redo = entry.redoAction.payload;
    return (
        action.clipId === inverse.clipId &&
        action.clipId === redo.clipId &&
        action.rightClipId === inverse.rightClipId &&
        action.rightClipId === redo.rightClipId &&
        isRestoreClipSplitSessionPayload(inverse) &&
        isRestoreClipSplitSessionPayload(redo) &&
        savedSplitSourceMatches(entry.id, inverse, redo) &&
        retiredTakeSourceMatches(
            'splitClipUndo',
            [inverse.rightClipId],
            inverse.retiredTakeLanes ?? [],
            inverse.retiredTakeSourceProof,
            entry.id
        ) &&
        splitResolvedBeatMatches(action, inverse) &&
        splitReplaySnapshotsMatch(inverse, redo)
    );
}

export function isRestoreTimeOperationSessionPayload(value: unknown): boolean {
    return isRecord(value) && timeOperationRestorePlan.isValid(value.plan);
}

/**
 * A saved insert or duplicate is replayable only when its undo and redo are the two directions of one
 * global restore plan: both plans valid, both global, and the redo exactly the undo reversed.
 */
function isGlobalTimeRestorePair(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.inverseAction?.type !== 'restoreTimeOperationState' ||
        entry.redoAction?.type !== 'restoreTimeOperationState'
    ) {
        return false;
    }
    const inversePlan: unknown = entry.inverseAction.payload.plan;
    const redoPlan: unknown = entry.redoAction.payload.plan;
    if (
        !timeOperationRestorePlan.isValid(inversePlan) ||
        !timeOperationRestorePlan.isValid(redoPlan) ||
        !isRecord(inversePlan) ||
        inversePlan.scope !== 'global' ||
        !isRecord(redoPlan) ||
        redoPlan.scope !== 'global'
    ) {
        return false;
    }
    try {
        return valuesEqual(reverseRestorePlan(inversePlan), redoPlan);
    } catch {
        return false;
    }
}

export function isInsertTimeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'insertTime') {
        return false;
    }
    const { atBeat, durationBeats } = entry.action.payload;
    return (
        Number.isFinite(atBeat) &&
        Number.isFinite(durationBeats) &&
        atBeat >= 0 &&
        durationBeats > 0 &&
        isGlobalTimeRestorePair(entry)
    );
}

export function isDuplicateTimeRangeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'duplicateTimeRange') {
        return false;
    }
    const { startBeat, endBeat } = entry.action.payload;
    return (
        Number.isFinite(startBeat) &&
        Number.isFinite(endBeat) &&
        startBeat >= 0 &&
        endBeat > startBeat &&
        isGlobalTimeRestorePair(entry)
    );
}

function isValidSelectedTrackIds(trackIds: unknown): trackIds is readonly string[] {
    return (
        Array.isArray(trackIds) &&
        trackIds.length > 0 &&
        trackIds.every((id) => typeof id === 'string' && id.trim().length > 0 && id.trim() === id) &&
        new Set(trackIds).size === trackIds.length
    );
}

function hasUnchangedNonSelectedTracks(
    expectedTracks: ReadonlyArray<{ id: string }>,
    replacementTracks: ReadonlyArray<{ id: string }>,
    selectedTrackIds: ReadonlySet<string>
): boolean {
    if (expectedTracks.length !== replacementTracks.length) {
        return false;
    }
    return expectedTracks.every((expectedTrack, index) => {
        const replacementTrack = replacementTracks[index];
        return (
            replacementTrack !== undefined &&
            expectedTrack.id === replacementTrack.id &&
            (selectedTrackIds.has(expectedTrack.id) || valuesEqual(expectedTrack, replacementTrack))
        );
    });
}

function reKeyedLanesTouchOnlyTrackIds(takeLanes: unknown, selectedTrackIds: ReadonlySet<string>): boolean {
    if (!isRecord(takeLanes) || !Array.isArray(takeLanes.reKeyedLanes)) {
        return true;
    }
    return takeLanes.reKeyedLanes.every(
        (transition) =>
            isRecord(transition) && typeof transition.trackId === 'string' && selectedTrackIds.has(transition.trackId)
    );
}

function selectedRangeTouchesOnlyTrackIds(inversePlan: Record<string, unknown>, trackIds: readonly string[]): boolean {
    if (
        !isRecord(inversePlan.local) ||
        !isRecord(inversePlan.local.expected) ||
        !isRecord(inversePlan.local.replacement)
    ) {
        return false;
    }
    const expectedState = timeOperationStateCodec.decodeTrackState(inversePlan.local.expected.trackState);
    const replacementState = timeOperationStateCodec.decodeTrackState(inversePlan.local.replacement.trackState);
    if (!expectedState || !replacementState) {
        return false;
    }
    const selectedTrackIds = new Set(trackIds);
    return (
        expectedState.selectedTrackId === replacementState.selectedTrackId &&
        valuesEqual(expectedState.ghostClips, replacementState.ghostClips) &&
        hasUnchangedNonSelectedTracks(expectedState.tracks, replacementState.tracks, selectedTrackIds) &&
        reKeyedLanesTouchOnlyTrackIds(inversePlan.takeLanes, selectedTrackIds)
    );
}

function hasMatchingDeleteTimeScope(
    action: { trackIds?: readonly string[] },
    inversePlan: Record<string, unknown>,
    redoPlan: Record<string, unknown>
): boolean {
    if (action.trackIds === undefined) {
        return inversePlan.scope === 'global' && redoPlan.scope === 'global';
    }
    return (
        isValidSelectedTrackIds(action.trackIds) &&
        inversePlan.scope === 'selected-range' &&
        redoPlan.scope === 'selected-range' &&
        selectedRangeTouchesOnlyTrackIds(inversePlan, action.trackIds)
    );
}

function hasValidDeleteTimePlans(
    action: { startBeat: number; endBeat: number; trackIds?: readonly string[] },
    inversePlan: unknown,
    redoPlan: unknown
): boolean {
    if (
        !timeOperationRestorePlan.isValid(inversePlan, action) ||
        !timeOperationRestorePlan.isValid(redoPlan, action) ||
        !isRecord(inversePlan) ||
        !isRecord(redoPlan) ||
        !hasMatchingDeleteTimeScope(action, inversePlan, redoPlan)
    ) {
        return false;
    }
    try {
        return valuesEqual(reverseRestorePlan(inversePlan), redoPlan);
    } catch {
        return false;
    }
}

export function isDeleteTimeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'deleteTime' ||
        entry.inverseAction?.type !== 'restoreTimeOperationState' ||
        entry.redoAction?.type !== 'restoreTimeOperationState'
    ) {
        return false;
    }
    const action = entry.action.payload;
    if (
        !Number.isFinite(action.startBeat) ||
        !Number.isFinite(action.endBeat) ||
        action.startBeat < 0 ||
        action.endBeat <= action.startBeat
    ) {
        return false;
    }
    return hasValidDeleteTimePlans(action, entry.inverseAction.payload.plan, entry.redoAction.payload.plan);
}
