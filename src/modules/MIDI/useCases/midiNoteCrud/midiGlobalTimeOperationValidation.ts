import type {
    MidiGeneratedNoteIdentityRequest,
    MidiGlobalTimeShiftClip,
} from '../../services/midiGlobalTimeStateTypes';
import type { MidiStoreState } from '../../stores/midiStore';

export type MidiGlobalTimeClipSnapshot = {
    clipId: string;
    startBeat: number;
    endBeat: number;
    midiOffsetBeats?: number;
};

export type MidiGlobalTimeOwnerSnapshot = {
    trackId: string;
    eligible: boolean;
    clips: readonly MidiGlobalTimeClipSnapshot[];
};

export type MidiGlobalTimeSplitOperation = {
    sourceClipId: string;
    newClipId: string;
    splitBeat: number;
    discardBeforeBeat?: number;
    /** Media windows that stay on the source clip beside the boundary split (#5112). */
    retainOnSourceWindows?: readonly { start: number; end: number }[];
    /** The source loops: the new clip copies its whole loop, and nothing is partitioned. */
    copiesLoopMaterial?: true;
};

export type MidiGlobalTimeCopyOperation = {
    sourceClipId: string;
    newClipId: string;
};

export type InsertMidiGlobalTimeOperation = {
    type: 'insert';
    atBeat: number;
    durationBeats: number;
};

export type DeleteMidiGlobalTimeOperation = {
    type: 'delete';
    startBeat: number;
    endBeat: number;
    splits: readonly MidiGlobalTimeSplitOperation[];
    removeClipIds: readonly string[];
};

export type DuplicateMidiGlobalTimeOperation = {
    type: 'duplicate';
    startBeat: number;
    endBeat: number;
    copies: readonly MidiGlobalTimeCopyOperation[];
};

export type MidiGlobalTimeOperation =
    InsertMidiGlobalTimeOperation | DeleteMidiGlobalTimeOperation | DuplicateMidiGlobalTimeOperation;

export type MidiGlobalTimeReplayNote = MidiGeneratedNoteIdentityRequest & {
    targetNoteId: string;
};

export type MidiGlobalTimeReplayPlan = {
    version: 1;
    notes: readonly MidiGlobalTimeReplayNote[];
};

export type PrepareMidiGlobalTimeTransactionInput = {
    operation: MidiGlobalTimeOperation;
    owners: readonly MidiGlobalTimeOwnerSnapshot[];
    replayPlan?: MidiGlobalTimeReplayPlan;
};

export type IndexedMidiClip = MidiGlobalTimeShiftClip;

export type ValidatedPreparationInput = {
    operation: MidiGlobalTimeOperation;
    clipsById: ReadonlyMap<string, IndexedMidiClip>;
    suppliedReplayPlan: unknown;
};

const INPUT_KEYS = ['operation', 'owners'] as const;
const INPUT_WITH_REPLAY_PLAN_KEYS = ['operation', 'owners', 'replayPlan'] as const;
const OWNER_KEYS = ['trackId', 'eligible', 'clips'] as const;
const CLIP_KEYS = ['clipId', 'startBeat', 'endBeat'] as const;
const CLIP_WITH_MIDI_OFFSET_KEYS = ['clipId', 'startBeat', 'endBeat', 'midiOffsetBeats'] as const;
const INSERT_OPERATION_KEYS = ['type', 'atBeat', 'durationBeats'] as const;
const DELETE_OPERATION_KEYS = ['type', 'startBeat', 'endBeat', 'splits', 'removeClipIds'] as const;
const DUPLICATE_OPERATION_KEYS = ['type', 'startBeat', 'endBeat', 'copies'] as const;
const SPLIT_OPERATION_KEYS = ['sourceClipId', 'newClipId', 'splitBeat'] as const;
const SPLIT_WITH_DISCARD_KEYS = ['sourceClipId', 'newClipId', 'splitBeat', 'discardBeforeBeat'] as const;
const SPLIT_WITH_RETAIN_KEYS = ['sourceClipId', 'newClipId', 'splitBeat', 'retainOnSourceWindows'] as const;
const SPLIT_WITH_DISCARD_AND_RETAIN_KEYS = [
    'sourceClipId',
    'newClipId',
    'splitBeat',
    'discardBeforeBeat',
    'retainOnSourceWindows',
] as const;
const SPLIT_COPYING_LOOP_KEYS = ['sourceClipId', 'newClipId', 'splitBeat', 'copiesLoopMaterial'] as const;
const RETAIN_WINDOW_KEYS = ['start', 'end'] as const;
const COPY_OPERATION_KEYS = ['sourceClipId', 'newClipId'] as const;
const REPLAY_PLAN_KEYS = ['version', 'notes'] as const;
const REPLAY_NOTE_KEYS = [
    'role',
    'sourceClipId',
    'sourceNoteId',
    'sourceNoteIndex',
    'targetClipId',
    'targetNoteId',
] as const;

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

function hasExactKeysForOptionalProperty(
    value: Record<string, unknown>,
    optionalProperty: string,
    keysWithoutOptionalProperty: readonly string[],
    keysWithOptionalProperty: readonly string[]
): boolean {
    if (Object.hasOwn(value, optionalProperty)) {
        return hasExactKeys(value, keysWithOptionalProperty);
    }

    return hasExactKeys(value, keysWithoutOptionalProperty);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isFiniteNonNegative(value: unknown): value is number {
    return isFiniteNumber(value) && value >= 0;
}

function isNonEmptyId(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function validateRetainWindows(value: unknown): { start: number; end: number }[] | null {
    if (!Array.isArray(value)) {
        return null;
    }
    const windows: { start: number; end: number }[] = [];
    for (const entry of value) {
        if (!isPlainObject(entry) || !hasExactKeys(entry, RETAIN_WINDOW_KEYS)) {
            return null;
        }
        if (!isFiniteNumber(entry.start) || !isFiniteNumber(entry.end) || entry.start >= entry.end) {
            return null;
        }
        windows.push({ start: entry.start, end: entry.end });
    }
    return windows;
}

function validateLoopCopyingSplit(value: Record<string, unknown>): MidiGlobalTimeSplitOperation | null {
    if (!hasExactKeys(value, SPLIT_COPYING_LOOP_KEYS) || value.copiesLoopMaterial !== true) {
        return null;
    }
    const { sourceClipId, newClipId, splitBeat } = value;
    if (!isNonEmptyId(sourceClipId) || !isNonEmptyId(newClipId) || !isFiniteNonNegative(splitBeat)) {
        return null;
    }
    return { sourceClipId, newClipId, splitBeat, copiesLoopMaterial: true };
}

function readSplitRetainWindows(
    value: Record<string, unknown>
): { valid: false } | { valid: true; windows: { start: number; end: number }[] | undefined } {
    if (!Object.hasOwn(value, 'retainOnSourceWindows')) {
        return { valid: true, windows: undefined };
    }
    const windows = validateRetainWindows(value.retainOnSourceWindows);
    if (!windows) {
        return { valid: false };
    }
    return { valid: true, windows };
}

function validateSplitFields(
    value: Record<string, unknown>,
    retainOnSourceWindows: { start: number; end: number }[] | undefined
): MidiGlobalTimeSplitOperation | null {
    const carriesRetain = retainOnSourceWindows !== undefined;
    if (
        !hasExactKeysForOptionalProperty(
            value,
            'discardBeforeBeat',
            carriesRetain ? SPLIT_WITH_RETAIN_KEYS : SPLIT_OPERATION_KEYS,
            carriesRetain ? SPLIT_WITH_DISCARD_AND_RETAIN_KEYS : SPLIT_WITH_DISCARD_KEYS
        )
    ) {
        return null;
    }

    const sourceClipId = value.sourceClipId;
    const newClipId = value.newClipId;
    const splitBeat = value.splitBeat;
    const discardBeforeBeat = value.discardBeforeBeat;
    if (!isNonEmptyId(sourceClipId) || !isNonEmptyId(newClipId) || !isFiniteNonNegative(splitBeat)) {
        return null;
    }
    const retainFields = retainOnSourceWindows === undefined ? {} : { retainOnSourceWindows };
    if (Object.hasOwn(value, 'discardBeforeBeat')) {
        if (!isFiniteNonNegative(discardBeforeBeat) || discardBeforeBeat > splitBeat) {
            return null;
        }
        return { sourceClipId, newClipId, splitBeat, discardBeforeBeat, ...retainFields };
    }
    return { sourceClipId, newClipId, splitBeat, ...retainFields };
}

function validateSplitOperation(value: unknown): MidiGlobalTimeSplitOperation | null {
    if (!isPlainObject(value)) {
        return null;
    }
    if (Object.hasOwn(value, 'copiesLoopMaterial')) {
        return validateLoopCopyingSplit(value);
    }
    const retained = readSplitRetainWindows(value);
    if (!retained.valid) {
        return null;
    }
    return validateSplitFields(value, retained.windows);
}

function validateCopyOperation(value: unknown): MidiGlobalTimeCopyOperation | null {
    if (!isPlainObject(value) || !hasExactKeys(value, COPY_OPERATION_KEYS)) {
        return null;
    }
    if (!isNonEmptyId(value.sourceClipId) || !isNonEmptyId(value.newClipId)) {
        return null;
    }

    return {
        sourceClipId: value.sourceClipId,
        newClipId: value.newClipId,
    };
}

function validateDeleteOperation(value: Record<string, unknown>): DeleteMidiGlobalTimeOperation | null {
    if (!hasExactKeys(value, DELETE_OPERATION_KEYS)) {
        return null;
    }

    const startBeat = value.startBeat;
    const endBeat = value.endBeat;
    if (!isFiniteNonNegative(startBeat) || !isFiniteNumber(endBeat) || endBeat <= startBeat) {
        return null;
    }
    if (!Array.isArray(value.splits) || !Array.isArray(value.removeClipIds)) {
        return null;
    }

    const splits: MidiGlobalTimeSplitOperation[] = [];
    for (const valueSplit of value.splits) {
        const split = validateSplitOperation(valueSplit);
        if (!split) {
            return null;
        }
        splits.push(split);
    }

    const removeClipIds: string[] = [];
    for (const clipId of value.removeClipIds) {
        if (!isNonEmptyId(clipId)) {
            return null;
        }
        removeClipIds.push(clipId);
    }

    return { type: 'delete', startBeat, endBeat, splits, removeClipIds };
}

function validateDuplicateOperation(value: Record<string, unknown>): DuplicateMidiGlobalTimeOperation | null {
    if (!hasExactKeys(value, DUPLICATE_OPERATION_KEYS)) {
        return null;
    }

    const startBeat = value.startBeat;
    const endBeat = value.endBeat;
    if (!isFiniteNonNegative(startBeat) || !isFiniteNumber(endBeat) || endBeat <= startBeat) {
        return null;
    }
    if (!Array.isArray(value.copies)) {
        return null;
    }

    const copies: MidiGlobalTimeCopyOperation[] = [];
    for (const valueCopy of value.copies) {
        const copy = validateCopyOperation(valueCopy);
        if (!copy) {
            return null;
        }
        copies.push(copy);
    }

    return { type: 'duplicate', startBeat, endBeat, copies };
}

function validateOperation(value: unknown): MidiGlobalTimeOperation | null {
    if (!isPlainObject(value)) {
        return null;
    }

    if (value.type === 'insert') {
        if (!hasExactKeys(value, INSERT_OPERATION_KEYS)) {
            return null;
        }
        if (!isFiniteNonNegative(value.atBeat) || !isFiniteNumber(value.durationBeats) || value.durationBeats <= 0) {
            return null;
        }
        const operationEndBeat = value.atBeat + value.durationBeats;
        if (!Number.isFinite(operationEndBeat)) {
            return null;
        }
        return { type: 'insert', atBeat: value.atBeat, durationBeats: value.durationBeats };
    }
    if (value.type === 'delete') {
        return validateDeleteOperation(value);
    }
    if (value.type === 'duplicate') {
        return validateDuplicateOperation(value);
    }

    return null;
}

type IndexedOwner = {
    trackId: string;
    eligible: boolean;
    clips: unknown[];
};

function readClipIndexOwner(owner: unknown): IndexedOwner | null {
    if (!isPlainObject(owner) || !hasExactKeys(owner, OWNER_KEYS)) {
        return null;
    }
    const trackId = owner.trackId;
    const eligible = owner.eligible;
    const clips = owner.clips;
    if (!isNonEmptyId(trackId) || typeof eligible !== 'boolean' || !Array.isArray(clips)) {
        return null;
    }
    return { trackId, eligible, clips };
}

function readMidiOffsetBeats(clip: Record<string, unknown>): number | null {
    if (!Object.hasOwn(clip, 'midiOffsetBeats')) {
        return 0;
    }
    const midiOffsetBeats = clip.midiOffsetBeats;
    if (!isFiniteNumber(midiOffsetBeats)) {
        return null;
    }
    return midiOffsetBeats;
}

function readIndexedClip(
    clip: unknown,
    eligible: boolean,
    ownerClipIds: Set<string>,
    clipsById: ReadonlyMap<string, IndexedMidiClip>
): IndexedMidiClip | null {
    if (!isPlainObject(clip)) {
        return null;
    }
    if (!hasExactKeysForOptionalProperty(clip, 'midiOffsetBeats', CLIP_KEYS, CLIP_WITH_MIDI_OFFSET_KEYS)) {
        return null;
    }
    const clipId = clip.clipId;
    const startBeat = clip.startBeat;
    const endBeat = clip.endBeat;
    if (!isNonEmptyId(clipId) || ownerClipIds.has(clipId) || clipsById.has(clipId)) {
        return null;
    }
    if (!isFiniteNumber(startBeat) || !isFiniteNumber(endBeat) || endBeat <= startBeat) {
        return null;
    }
    const midiOffsetBeats = readMidiOffsetBeats(clip);
    if (midiOffsetBeats === null) {
        return null;
    }
    return { clipId, eligible, startBeat, endBeat, midiOffsetBeats };
}

function createClipIndex(owners: unknown): ReadonlyMap<string, IndexedMidiClip> | null {
    if (!Array.isArray(owners)) {
        return null;
    }

    const trackIds = new Set<string>();
    const clipsById = new Map<string, IndexedMidiClip>();
    for (const owner of owners) {
        const parsedOwner = readClipIndexOwner(owner);
        if (!parsedOwner || trackIds.has(parsedOwner.trackId)) {
            return null;
        }
        const ownerClipIds = new Set<string>();
        for (const clip of parsedOwner.clips) {
            const indexed = readIndexedClip(clip, parsedOwner.eligible, ownerClipIds, clipsById);
            if (!indexed) {
                return null;
            }
            ownerClipIds.add(indexed.clipId);
            clipsById.set(indexed.clipId, indexed);
        }
        trackIds.add(parsedOwner.trackId);
    }
    return clipsById;
}

function validateInput(input: unknown): ValidatedPreparationInput | null {
    if (!isPlainObject(input)) {
        return null;
    }
    if (!hasExactKeysForOptionalProperty(input, 'replayPlan', INPUT_KEYS, INPUT_WITH_REPLAY_PLAN_KEYS)) {
        return null;
    }

    const operation = validateOperation(input.operation);
    const clipsById = createClipIndex(input.owners);
    if (!operation || !clipsById) {
        return null;
    }

    return { operation, clipsById, suppliedReplayPlan: input.replayPlan };
}
function replayNoteMatchesRequest(
    value: unknown,
    request: MidiGeneratedNoteIdentityRequest
): value is MidiGlobalTimeReplayNote {
    if (!isPlainObject(value) || !hasExactKeys(value, REPLAY_NOTE_KEYS)) {
        return false;
    }

    return (
        value.role === request.role &&
        value.sourceClipId === request.sourceClipId &&
        value.sourceNoteId === request.sourceNoteId &&
        value.sourceNoteIndex === request.sourceNoteIndex &&
        value.targetClipId === request.targetClipId &&
        isNonEmptyId(value.targetNoteId)
    );
}

function isValidReplayPlan(
    value: unknown,
    requests: readonly MidiGeneratedNoteIdentityRequest[]
): value is MidiGlobalTimeReplayPlan {
    if (!isPlainObject(value) || !hasExactKeys(value, REPLAY_PLAN_KEYS) || value.version !== 1) {
        return false;
    }
    if (!Array.isArray(value.notes) || value.notes.length !== requests.length) {
        return false;
    }

    for (const [index, request] of requests.entries()) {
        if (!replayNoteMatchesRequest(value.notes[index], request)) {
            return false;
        }
    }

    return true;
}

function isEligibleTarget(clipId: string, clipsById: ReadonlyMap<string, IndexedMidiClip>): boolean {
    return clipsById.get(clipId)?.eligible === true;
}

function hasMidiData(state: MidiStoreState, clipId: string): boolean {
    return (
        Object.hasOwn(state.notesByClipId, clipId) ||
        Object.hasOwn(state.ccByClipId, clipId) ||
        Object.hasOwn(state.pitchBendByClipId, clipId)
    );
}

export const midiGlobalTimeOperationValidation = {
    validateInput,
    isValidReplayPlan,
    isEligibleTarget,
    hasMidiData,
};
