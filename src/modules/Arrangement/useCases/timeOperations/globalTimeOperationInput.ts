import { hasExactAudioSourceFields } from '#/utils/hasExactAudioSourceFields';

import { type Clip, type Track } from '../../models/Track';
import { type TrackState } from '../../repositories/track/getTrackState';
import { type MarkerStoreState } from '../../stores/markerStore';

import { insertAudioSplitHelpers } from './insertAudioSplitHelpers';
import { timeOperationAlternativeOwners } from './timeOperationAlternativeOwners';
import { type TimeOperationDependencies } from './timeOperationDependencies';

export type InsertGlobalTimeOperation = {
    type: 'insert';
    atBeat: number;
    durationBeats: number;
};

export type DeleteGlobalTimeOperation = {
    type: 'delete';
    startBeat: number;
    endBeat: number;
};

export type DuplicateGlobalTimeOperation = {
    type: 'duplicate';
    startBeat: number;
    endBeat: number;
};

export type GlobalTimeOperation = InsertGlobalTimeOperation | DeleteGlobalTimeOperation | DuplicateGlobalTimeOperation;

export type ClipIdentityRole = 'insert-right' | 'delete-right' | 'delete-discard' | 'duplicate-copy';

export type ClipIdentityRequest = {
    role: ClipIdentityRole;
    sourceTrackId: string;
    sourceClipId: string;
};

export type ClipReplayIdentity = ClipIdentityRequest & {
    targetClipId: string;
};

type MidiPreparation = ReturnType<TimeOperationDependencies['prepareMidiGlobalTimeTransaction']>;
type MidiReplayPlan = MidiPreparation['replayPlan'];

export type GlobalTimeReplayPlan = {
    version: 1;
    operation: GlobalTimeOperation;
    clips: readonly ClipReplayIdentity[];
    midi: MidiReplayPlan;
};

export type ExecuteGlobalTimeOperationInput = {
    operation: GlobalTimeOperation;
    replayPlan?: GlobalTimeReplayPlan;
};

export type AppliedGlobalTimeResult = {
    status: 'applied';
    hasChanges: true;
    replayPlan: GlobalTimeReplayPlan;
    inversePlan: Record<string, unknown>;
};

export type NoChangeGlobalTimeResult = {
    status: 'no-change';
    hasChanges: false;
    replayPlan: GlobalTimeReplayPlan;
    inversePlan: null;
};

export type RejectedGlobalTimeResult = {
    status: 'rejected';
    hasChanges: false;
    replayPlan: null;
    inversePlan: null;
};

export type GlobalTimeResult = AppliedGlobalTimeResult | NoChangeGlobalTimeResult | RejectedGlobalTimeResult;

export type NormalizedOwner = {
    id: string;
    source: Track;
    clips: readonly {
        id: string;
        source: Clip;
    }[];
    acceptsClipUpdate: boolean;
};

const INPUT_KEYS = ['operation'] as const;
const INPUT_WITH_REPLAY_KEYS = ['operation', 'replayPlan'] as const;
const INSERT_KEYS = ['type', 'atBeat', 'durationBeats'] as const;
const RANGE_KEYS = ['type', 'startBeat', 'endBeat'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }

    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const valueKeys = Object.keys(value);
    return valueKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function hasExactOptionalReplayKey(value: Record<string, unknown>): boolean {
    if (Object.hasOwn(value, 'replayPlan')) {
        return hasExactKeys(value, INPUT_WITH_REPLAY_KEYS);
    }
    return hasExactKeys(value, INPUT_KEYS);
}

function isFiniteNonNegative(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonEmptyId(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function readInsertOperationShape(value: Record<string, unknown>): { atBeat: number; durationBeats: number } | null {
    if (!hasExactKeys(value, INSERT_KEYS)) {
        return null;
    }
    if (!isFiniteNonNegative(value.atBeat)) {
        return null;
    }
    if (typeof value.durationBeats !== 'number' || !Number.isFinite(value.durationBeats)) {
        return null;
    }
    if (value.durationBeats <= 0 || !Number.isFinite(value.atBeat + value.durationBeats)) {
        return null;
    }
    return { atBeat: value.atBeat, durationBeats: value.durationBeats };
}

function readRangeOperationShape(value: Record<string, unknown>): { startBeat: number; endBeat: number } | null {
    if (!hasExactKeys(value, RANGE_KEYS)) {
        return null;
    }
    if (!isFiniteNonNegative(value.startBeat)) {
        return null;
    }
    if (typeof value.endBeat !== 'number' || !Number.isFinite(value.endBeat) || value.endBeat <= value.startBeat) {
        return null;
    }
    return { startBeat: value.startBeat, endBeat: value.endBeat };
}

function validateOperation(value: unknown): GlobalTimeOperation | null {
    if (!isPlainObject(value)) {
        return null;
    }

    if (value.type === 'insert') {
        const insert = readInsertOperationShape(value);
        if (!insert) {
            return null;
        }
        return { type: 'insert', ...insert };
    }

    if (value.type !== 'delete' && value.type !== 'duplicate') {
        return null;
    }
    const range = readRangeOperationShape(value);
    if (!range) {
        return null;
    }

    if (value.type === 'delete') {
        return { type: 'delete', ...range };
    }
    return { type: 'duplicate', ...range };
}

function operationsMatch(left: GlobalTimeOperation, right: GlobalTimeOperation): boolean {
    if (left.type !== right.type) {
        return false;
    }
    if (left.type === 'insert' && right.type === 'insert') {
        return left.atBeat === right.atBeat && left.durationBeats === right.durationBeats;
    }
    if (left.type === 'insert' || right.type === 'insert') {
        return false;
    }
    return left.startBeat === right.startBeat && left.endBeat === right.endBeat;
}

function validateInput(input: unknown): {
    operation: GlobalTimeOperation;
    suppliedReplayPlan: unknown;
} | null {
    if (!isPlainObject(input) || !hasExactOptionalReplayKey(input)) {
        return null;
    }

    const operation = validateOperation(input.operation);
    if (!operation) {
        return null;
    }

    return {
        operation,
        suppliedReplayPlan: input.replayPlan,
    };
}

function isUnknownArray(value: unknown): value is unknown[] {
    return Array.isArray(value);
}

function hasValidClipIdentityAndTimes(clip: Record<string, unknown>): boolean {
    if (!isNonEmptyId(clip.id) || !isNonEmptyId(clip.trackId)) {
        return false;
    }
    if (!isFiniteNonNegative(clip.startBeat) || !isFiniteNonNegative(clip.endBeat)) {
        return false;
    }
    if (clip.endBeat <= clip.startBeat) {
        return false;
    }
    return clip.type === 'audio' || clip.type === 'midi';
}

function hasValidClipOffsets(clip: Record<string, unknown>): boolean {
    if (clip.midiOffsetBeats !== undefined) {
        if (typeof clip.midiOffsetBeats !== 'number' || !Number.isFinite(clip.midiOffsetBeats)) {
            return false;
        }
    }
    if (clip.audioOffsetBeats !== undefined) {
        if (typeof clip.audioOffsetBeats !== 'number' || !Number.isFinite(clip.audioOffsetBeats)) {
            return false;
        }
    }
    return true;
}

function hasValidClipMixFields(clip: Record<string, unknown>): boolean {
    if (typeof clip.fadeInBeats !== 'number' || typeof clip.fadeOutBeats !== 'number') {
        return false;
    }
    if (typeof clip.gain !== 'number' || typeof clip.color !== 'string') {
        return false;
    }
    return typeof clip.locked === 'boolean' && typeof clip.muted === 'boolean';
}

function validateClip(value: unknown): value is Clip {
    if (!isPlainObject(value)) {
        return false;
    }
    if (!hasValidClipIdentityAndTimes(value)) {
        return false;
    }
    if (!hasValidClipOffsets(value)) {
        return false;
    }
    if (!hasValidClipMixFields(value)) {
        return false;
    }
    return hasExactAudioSourceFields(value);
}

function validateOwners(state: TrackState): readonly NormalizedOwner[] | null {
    const owners = timeOperationAlternativeOwners.normalizeTimeOperationOwners(state);
    if (!owners) {
        return null;
    }

    for (const owner of owners) {
        for (const normalizedClip of owner.clips) {
            if (!validateClip(normalizedClip.source)) {
                return null;
            }
        }
    }
    return owners;
}

function isValidComputedTime(value: number): boolean {
    return Number.isFinite(value) && value >= 0;
}

function isValidComputedOffset(value: number): boolean {
    return Number.isFinite(value);
}

function hasValidInsertedClipTimes(
    clip: Clip,
    operation: InsertGlobalTimeOperation,
    operationMode: GlobalTimeOperation['type']
): boolean {
    if (clip.endBeat <= operation.atBeat) {
        return true;
    }
    if (clip.startBeat >= operation.atBeat) {
        if (!isValidComputedTime(clip.startBeat + operation.durationBeats)) {
            return false;
        }
        if (
            clip.loopOriginBeat !== undefined &&
            !isValidComputedOffset(clip.loopOriginBeat + operation.durationBeats)
        ) {
            return false;
        }
        if (
            clip.audioLoopPassOriginBeat !== undefined &&
            !isValidComputedOffset(clip.audioLoopPassOriginBeat + operation.durationBeats)
        ) {
            return false;
        }
        return isValidComputedTime(clip.endBeat + operation.durationBeats);
    }
    if (operationMode === 'insert' && insertAudioSplitHelpers.isStraddlingAudioClip(clip, operation.atBeat)) {
        return insertAudioSplitHelpers.hasValidStraddlingAudioInsert(clip, operation);
    }
    return isValidComputedTime(clip.endBeat + operation.durationBeats);
}

function hasValidDeleteOffset(clip: Clip, operationEndBeat: number): boolean {
    const audioOffsetBeats = clip.audioOffsetBeats ?? 0;
    return isValidComputedOffset(audioOffsetBeats + (operationEndBeat - clip.startBeat));
}

function hasValidDeleteMidiSplitTimes(clip: Clip, splitTimelineBeat: number, discardTimelineBeat: number): boolean {
    if (clip.type !== 'midi') {
        return true;
    }
    const midiOffsetBeats = clip.midiOffsetBeats ?? 0;
    if (!isValidComputedTime(splitTimelineBeat - clip.startBeat + midiOffsetBeats)) {
        return false;
    }
    return isValidComputedTime(discardTimelineBeat - clip.startBeat + midiOffsetBeats);
}

function hasValidShiftedClipAfterDelete(clip: Clip, durationBeats: number): boolean {
    if (!isValidComputedTime(clip.startBeat - durationBeats)) {
        return false;
    }
    return isValidComputedTime(clip.endBeat - durationBeats);
}

function hasValidSpanningDeletedClipTimes(
    clip: Clip,
    operation: DeleteGlobalTimeOperation,
    durationBeats: number
): boolean {
    if (!isValidComputedTime(clip.endBeat - durationBeats)) {
        return false;
    }
    if (!hasValidDeleteOffset(clip, operation.endBeat)) {
        return false;
    }
    return hasValidDeleteMidiSplitTimes(clip, operation.endBeat, operation.startBeat);
}

function hasValidDeletedClipTimes(clip: Clip, operation: DeleteGlobalTimeOperation): boolean {
    const durationBeats = operation.endBeat - operation.startBeat;
    if (clip.endBeat <= operation.startBeat) {
        return true;
    }
    if (clip.startBeat >= operation.endBeat) {
        return hasValidShiftedClipAfterDelete(clip, durationBeats);
    }
    if (clip.startBeat >= operation.startBeat && clip.endBeat <= operation.endBeat) {
        return true;
    }
    if (clip.startBeat < operation.startBeat && clip.endBeat > operation.endBeat) {
        return hasValidSpanningDeletedClipTimes(clip, operation, durationBeats);
    }
    if (clip.startBeat < operation.startBeat) {
        return hasValidDeleteMidiSplitTimes(clip, operation.startBeat, operation.startBeat);
    }
    if (!isValidComputedTime(clip.endBeat - durationBeats)) {
        return false;
    }
    if (!hasValidDeleteOffset(clip, operation.endBeat)) {
        return false;
    }
    return hasValidDeleteMidiSplitTimes(clip, operation.endBeat, operation.endBeat);
}

function hasValidInsertedMarkerTimes(state: MarkerStoreState, operation: InsertGlobalTimeOperation): boolean {
    for (const marker of state.markers) {
        if (marker.beat >= operation.atBeat && !isValidComputedTime(marker.beat + operation.durationBeats)) {
            return false;
        }
    }
    for (const section of state.sections) {
        if (section.endBeat <= operation.atBeat) {
            continue;
        }
        if (section.startBeat >= operation.atBeat) {
            if (!isValidComputedTime(section.startBeat + operation.durationBeats)) {
                return false;
            }
            if (!isValidComputedTime(section.endBeat + operation.durationBeats)) {
                return false;
            }
            continue;
        }
        if (!isValidComputedTime(section.endBeat + operation.durationBeats)) {
            return false;
        }
    }
    return true;
}

function hasValidDeletedSectionTime(
    section: MarkerStoreState['sections'][number],
    operation: DeleteGlobalTimeOperation,
    durationBeats: number
): boolean {
    if (section.endBeat <= operation.startBeat) {
        return true;
    }
    if (section.startBeat >= operation.endBeat) {
        return (
            isValidComputedTime(section.startBeat - durationBeats) &&
            isValidComputedTime(section.endBeat - durationBeats)
        );
    }
    if (section.startBeat >= operation.startBeat && section.endBeat <= operation.endBeat) {
        return true;
    }
    if (section.startBeat < operation.startBeat && section.endBeat > operation.endBeat) {
        return isValidComputedTime(section.endBeat - durationBeats);
    }
    if (section.startBeat >= operation.startBeat) {
        return isValidComputedTime(section.endBeat - durationBeats);
    }
    return true;
}

function hasValidDeletedMarkerTimes(state: MarkerStoreState, operation: DeleteGlobalTimeOperation): boolean {
    const durationBeats = operation.endBeat - operation.startBeat;
    for (const marker of state.markers) {
        if (marker.beat >= operation.endBeat && !isValidComputedTime(marker.beat - durationBeats)) {
            return false;
        }
    }
    for (const section of state.sections) {
        if (!hasValidDeletedSectionTime(section, operation, durationBeats)) {
            return false;
        }
    }
    return true;
}

function hasValidDuplicateCopyTimes(clip: Clip, operation: DuplicateGlobalTimeOperation): boolean {
    if (clip.startBeat < operation.startBeat || clip.endBeat > operation.endBeat) {
        return true;
    }
    const durationBeats = operation.endBeat - operation.startBeat;
    if (!isValidComputedTime(clip.startBeat + durationBeats)) {
        return false;
    }
    return isValidComputedTime(clip.endBeat + durationBeats);
}

function insertionOperationFor(operation: GlobalTimeOperation): InsertGlobalTimeOperation | null {
    if (operation.type === 'insert') {
        return operation;
    }
    if (operation.type === 'duplicate') {
        return {
            type: 'insert',
            atBeat: operation.endBeat,
            durationBeats: operation.endBeat - operation.startBeat,
        };
    }
    return null;
}

function hasValidOwnerComputedTimes(
    owners: readonly NormalizedOwner[],
    operation: GlobalTimeOperation,
    insertionOperation: InsertGlobalTimeOperation | null
): boolean {
    for (const owner of owners) {
        if (!owner.acceptsClipUpdate) {
            continue;
        }
        for (const normalizedClip of owner.clips) {
            const clip = normalizedClip.source;
            if (insertionOperation && !hasValidInsertedClipTimes(clip, insertionOperation, operation.type)) {
                return false;
            }
            if (operation.type === 'duplicate' && !hasValidDuplicateCopyTimes(clip, operation)) {
                return false;
            }
            if (operation.type === 'delete' && !hasValidDeletedClipTimes(clip, operation)) {
                return false;
            }
        }
    }
    return true;
}

function hasValidComputedTimes(
    owners: readonly NormalizedOwner[],
    markerState: MarkerStoreState,
    operation: GlobalTimeOperation
): boolean {
    const insertionOperation = insertionOperationFor(operation);
    if (!hasValidOwnerComputedTimes(owners, operation, insertionOperation)) {
        return false;
    }
    if (insertionOperation) {
        return hasValidInsertedMarkerTimes(markerState, insertionOperation);
    }
    if (operation.type !== 'delete') {
        return false;
    }
    return hasValidDeletedMarkerTimes(markerState, operation);
}

function hasValidMarkerStateIds(state: MarkerStoreState): boolean {
    const markerIds = new Set<string>();
    for (const marker of state.markers) {
        if (!isNonEmptyId(marker.id) || markerIds.has(marker.id) || !isFiniteNonNegative(marker.beat)) {
            return false;
        }
        markerIds.add(marker.id);
    }
    return true;
}

function hasValidSectionStateIds(state: MarkerStoreState): boolean {
    const sectionIds = new Set<string>();
    for (const section of state.sections) {
        if (
            !isNonEmptyId(section.id) ||
            sectionIds.has(section.id) ||
            !isFiniteNonNegative(section.startBeat) ||
            !isFiniteNonNegative(section.endBeat) ||
            section.endBeat < section.startBeat
        ) {
            return false;
        }
        sectionIds.add(section.id);
    }
    return true;
}

function validateMarkerState(state: MarkerStoreState | null): state is MarkerStoreState {
    if (!state || !Array.isArray(state.markers) || !Array.isArray(state.sections)) {
        return false;
    }
    if (!hasValidMarkerStateIds(state)) {
        return false;
    }
    return hasValidSectionStateIds(state);
}

function toOwnerTimeOperation(operation: GlobalTimeOperation) {
    if (operation.type === 'insert') {
        return operation;
    }
    if (operation.type === 'delete') {
        return operation;
    }
    return {
        type: 'insert' as const,
        atBeat: operation.endBeat,
        durationBeats: operation.endBeat - operation.startBeat,
    };
}

export const globalTimeOperationInput = {
    isPlainObject,
    hasExactKeys,
    isUnknownArray,
    isNonEmptyId,
    validateOperation,
    operationsMatch,
    validateInput,
    validateOwners,
    hasValidComputedTimes,
    validateMarkerState,
    toOwnerTimeOperation,
};
