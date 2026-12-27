import { createStore } from '#/infra/store/createStore';
import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';
import { type Store } from '#/infra/store/types';
import { PITCH_BEND_MAX, PITCH_BEND_MIN } from '#/utils/midiData';

import {
    isValidMidiArticulation,
    isValidMidiExpressionCurve,
    isValidMidiNoteExpression,
    MIDI_EXPRESSION_DIMENSIONS,
    MIDI_NOTE_OPTIONAL_KEYS,
    MIDI_NOTE_REQUIRED_KEYS,
    MIDI_PITCH_BEND_OPTIONAL_KEYS,
    MIDI_PITCH_BEND_REQUIRED_KEYS,
    type MidiNote,
    type MidiNoteExpression,
    type MidiCC,
    type MidiPitchBend,
} from '../models/MidiNote';

export { isValidMidiNoteExpression } from '../models/MidiNote';

const DOC_PREFIX_ROOT = 'root';

export type MidiStoreState = {
    probabilitySeed: number;
    notesByClipId: Record<string, MidiNote[]>;
    ccByClipId: Record<string, MidiCC[]>;
    pitchBendByClipId: Record<string, MidiPitchBend[]>;
    /** Clip ids already converted by migrateAbsoluteMidiNotes — the
     * migration must run exactly once per clip or every project load
     * corrupts notes further (M-144). */
    migratedAbsoluteNoteClipIds?: string[];
    /** Coordinate format of the stored note positions. Absent means legacy
     * or unknown data whose format migrateAbsoluteMidiNotes still has to
     * discriminate; 'clip-relative' marks data it must never rewrite. */
    noteCoordinateFormat?: 'clip-relative';
};

export type MidiStoreStateInput = Omit<MidiStoreState, 'probabilitySeed'> & {
    probabilitySeed?: number;
};

export const LEGACY_MIDI_PROBABILITY_SEED = 0x6d2b79f5;

export const defaultMidiStoreState: MidiStoreState = {
    probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
    notesByClipId: {},
    ccByClipId: {},
    pitchBendByClipId: {},
    noteCoordinateFormat: 'clip-relative',
};

const MIDI_STORE_STATE_KEYS = ['probabilitySeed', 'notesByClipId', 'ccByClipId', 'pitchBendByClipId'] as const;
const MIDI_STORE_STATE_OPTIONAL_KEYS = ['migratedAbsoluteNoteClipIds', 'noteCoordinateFormat'] as const;
const MIDI_CC_KEYS = ['id', 'controller', 'value', 'beat', 'channel'] as const;

const MIDI_STORE_STATE_ALLOWED_KEYS = new Set<string>([...MIDI_STORE_STATE_KEYS, ...MIDI_STORE_STATE_OPTIONAL_KEYS]);
const MIDI_NOTE_ALLOWED_KEYS = new Set<string>([...MIDI_NOTE_REQUIRED_KEYS, ...MIDI_NOTE_OPTIONAL_KEYS]);
const MIDI_CC_ALLOWED_KEYS = new Set<string>(MIDI_CC_KEYS);
const MIDI_PITCH_BEND_ALLOWED_KEYS = new Set<string>([
    ...MIDI_PITCH_BEND_REQUIRED_KEYS,
    ...MIDI_PITCH_BEND_OPTIONAL_KEYS,
]);

type HasExactKeysInput = {
    value: object;
    requiredKeys: readonly string[];
    allowedKeys: ReadonlySet<string>;
};

function hasExactKeys({ value, requiredKeys, allowedKeys }: HasExactKeysInput): boolean {
    for (let index = 0; index < requiredKeys.length; index += 1) {
        const key = requiredKeys[index];
        if (key === undefined || !Object.hasOwn(value, key)) {
            return false;
        }
    }
    for (const key in value) {
        if (Object.hasOwn(value, key) && !allowedKeys.has(key)) {
            return false;
        }
    }
    return true;
}

function isPlainObject(value: unknown): value is { [key: string]: unknown } {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

export function isValidMidiProbabilitySeed(value: unknown): value is number {
    return isFiniteNumber(value) && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
}

function isValidMidiNote(value: unknown): value is MidiNote {
    return (
        isPlainObject(value) &&
        'id' in value &&
        typeof value.id === 'string' &&
        'pitch' in value &&
        isFiniteNumber(value.pitch) &&
        'startBeat' in value &&
        isFiniteNumber(value.startBeat) &&
        'duration' in value &&
        isFiniteNumber(value.duration) &&
        'velocity' in value &&
        isFiniteNumber(value.velocity)
    );
}

function hasValidMidiNoteOptionals(value: MidiNote): boolean {
    return (
        (!('probability' in value) || value.probability === undefined || isFiniteNumber(value.probability)) &&
        (!('pressure' in value) || value.pressure === undefined || isFiniteNumber(value.pressure)) &&
        (!('slide' in value) || value.slide === undefined || isFiniteNumber(value.slide)) &&
        (!('pitchBend' in value) || value.pitchBend === undefined || isFiniteNumber(value.pitchBend)) &&
        (!('pitchBendRangeSemitones' in value) ||
            value.pitchBendRangeSemitones === undefined ||
            isFiniteNumber(value.pitchBendRangeSemitones)) &&
        (!('channel' in value) || value.channel === undefined || isFiniteNumber(value.channel)) &&
        (!('recordingPassIndex' in value) ||
            (typeof value.recordingPassIndex === 'number' &&
                Number.isSafeInteger(value.recordingPassIndex) &&
                value.recordingPassIndex >= 0)) &&
        (!('articulation' in value) ||
            value.articulation === undefined ||
            isValidMidiArticulation(value.articulation)) &&
        (!('expression' in value) ||
            value.expression === undefined ||
            isValidMidiNoteExpression(value.expression, value.duration))
    );
}

function isExactMidiNote(value: unknown): value is MidiNote {
    return (
        isValidMidiNote(value) &&
        hasValidMidiNoteOptionals(value) &&
        hasExactKeys({
            value,
            requiredKeys: MIDI_NOTE_REQUIRED_KEYS,
            allowedKeys: MIDI_NOTE_ALLOWED_KEYS,
        })
    );
}

/**
 * The note's valid curves, each kept or dropped on its own — the same rule the
 * scalars follow here: a malformed optional is stripped, the note survives.
 */
function normalizeMidiNoteExpression(value: unknown, duration: number): MidiNoteExpression | undefined {
    if (!isPlainObject(value)) {
        return undefined;
    }
    const normalized: MidiNoteExpression = {};
    let hasCurve = false;
    for (const dimension of MIDI_EXPRESSION_DIMENSIONS) {
        const curve = value[dimension];
        if (isValidMidiExpressionCurve(dimension, curve, duration)) {
            normalized[dimension] = curve.map((point) => ({ offsetBeats: point.offsetBeats, value: point.value }));
            hasCurve = true;
        }
    }
    if (!hasCurve) {
        return undefined;
    }
    return normalized;
}

function normalizeMidiNote(note: MidiNote): MidiNote {
    const normalizedNote: MidiNote = {
        id: note.id,
        pitch: note.pitch,
        startBeat: note.startBeat,
        duration: note.duration,
        velocity: note.velocity,
    };

    if (isFiniteNumber(note.probability)) {
        normalizedNote.probability = note.probability;
    }
    if (isFiniteNumber(note.pressure)) {
        normalizedNote.pressure = note.pressure;
    }
    if (isFiniteNumber(note.slide)) {
        normalizedNote.slide = note.slide;
    }
    if (isFiniteNumber(note.pitchBend)) {
        normalizedNote.pitchBend = note.pitchBend;
    }
    if (isFiniteNumber(note.pitchBendRangeSemitones)) {
        normalizedNote.pitchBendRangeSemitones = note.pitchBendRangeSemitones;
    }
    if (isFiniteNumber(note.channel)) {
        normalizedNote.channel = note.channel;
    }
    if (
        typeof note.recordingPassIndex === 'number' &&
        Number.isSafeInteger(note.recordingPassIndex) &&
        note.recordingPassIndex >= 0
    ) {
        normalizedNote.recordingPassIndex = note.recordingPassIndex;
    }
    if (isValidMidiArticulation(note.articulation)) {
        normalizedNote.articulation = note.articulation;
    }
    const expression = normalizeMidiNoteExpression(note.expression, note.duration);
    if (expression !== undefined) {
        normalizedNote.expression = expression;
    }

    return normalizedNote;
}

function isValidMidiCc(value: unknown): value is MidiCC {
    return (
        isPlainObject(value) &&
        'id' in value &&
        typeof value.id === 'string' &&
        'controller' in value &&
        isFiniteNumber(value.controller) &&
        'value' in value &&
        isFiniteNumber(value.value) &&
        'beat' in value &&
        isFiniteNumber(value.beat) &&
        'channel' in value &&
        isFiniteNumber(value.channel)
    );
}

function isExactMidiCc(value: unknown): value is MidiCC {
    return (
        isValidMidiCc(value) && hasExactKeys({ value, requiredKeys: MIDI_CC_KEYS, allowedKeys: MIDI_CC_ALLOWED_KEYS })
    );
}

function normalizeMidiCc(event: MidiCC): MidiCC {
    return {
        id: event.id,
        controller: event.controller,
        value: event.value,
        beat: event.beat,
        channel: event.channel,
    };
}

function hasValidPitchBendOptionalFlags(value: { [key: string]: unknown }): boolean {
    return (
        (!('channelScoped' in value) || typeof value.channelScoped === 'boolean') &&
        (!('noteStartOnly' in value) || typeof value.noteStartOnly === 'boolean')
    );
}

function isValidMidiPitchBend(value: unknown): value is MidiPitchBend {
    return (
        isPlainObject(value) &&
        'id' in value &&
        typeof value.id === 'string' &&
        'value' in value &&
        isFiniteNumber(value.value) &&
        Number.isInteger(value.value) &&
        value.value >= PITCH_BEND_MIN &&
        value.value <= PITCH_BEND_MAX &&
        'beat' in value &&
        isFiniteNumber(value.beat) &&
        'channel' in value &&
        isFiniteNumber(value.channel) &&
        hasValidPitchBendOptionalFlags(value)
    );
}

function isExactMidiPitchBend(value: unknown): value is MidiPitchBend {
    return (
        isValidMidiPitchBend(value) &&
        hasExactKeys({
            value,
            requiredKeys: MIDI_PITCH_BEND_REQUIRED_KEYS,
            allowedKeys: MIDI_PITCH_BEND_ALLOWED_KEYS,
        })
    );
}

function normalizeMidiPitchBend(event: MidiPitchBend): MidiPitchBend {
    const normalized: MidiPitchBend = {
        id: event.id,
        value: event.value,
        beat: event.beat,
        channel: event.channel,
    };
    if (event.channelScoped !== undefined) {
        normalized.channelScoped = event.channelScoped;
    }
    if (event.noteStartOnly !== undefined) {
        normalized.noteStartOnly = event.noteStartOnly;
    }
    return normalized;
}

type NormalizeClipMapInput<TRow> = {
    value: unknown;
    isValidRow: (value: unknown) => value is TRow;
    normalizeRow: (value: TRow) => TRow;
};

function normalizeClipMap<TRow>({
    value,
    isValidRow,
    normalizeRow,
}: NormalizeClipMapInput<TRow>): Record<string, TRow[]> {
    if (!isPlainObject(value)) {
        return {};
    }

    const normalizedClipMap: Record<string, TRow[]> = {};

    for (const [clipId, rows] of Object.entries(value)) {
        if (!Array.isArray(rows)) {
            continue;
        }

        normalizedClipMap[clipId] = rows.filter(isValidRow).map(normalizeRow);
    }

    return normalizedClipMap;
}

function isExactNoteClipMap(value: unknown): value is Record<string, MidiNote[]> {
    return (
        isPlainObject(value) && Object.values(value).every((rows) => Array.isArray(rows) && rows.every(isExactMidiNote))
    );
}

function isExactCcClipMap(value: unknown): value is Record<string, MidiCC[]> {
    return (
        isPlainObject(value) && Object.values(value).every((rows) => Array.isArray(rows) && rows.every(isExactMidiCc))
    );
}

function isExactPitchBendClipMap(value: unknown): value is Record<string, MidiPitchBend[]> {
    return (
        isPlainObject(value) &&
        Object.values(value).every((rows) => Array.isArray(rows) && rows.every(isExactMidiPitchBend))
    );
}

function isMigratedClipIdList(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isClipRelativeFormat(value: unknown): value is 'clip-relative' {
    return value === 'clip-relative';
}

function isExactMidiStoreState(value: unknown): value is MidiStoreState {
    return (
        isPlainObject(value) &&
        hasExactKeys({
            value,
            requiredKeys: MIDI_STORE_STATE_KEYS,
            allowedKeys: MIDI_STORE_STATE_ALLOWED_KEYS,
        }) &&
        isValidMidiProbabilitySeed(value.probabilitySeed) &&
        isExactNoteClipMap(value.notesByClipId) &&
        isExactCcClipMap(value.ccByClipId) &&
        isExactPitchBendClipMap(value.pitchBendByClipId) &&
        (value.migratedAbsoluteNoteClipIds === undefined || isMigratedClipIdList(value.migratedAbsoluteNoteClipIds)) &&
        (value.noteCoordinateFormat === undefined || isClipRelativeFormat(value.noteCoordinateFormat))
    );
}

function refuseMalformedRecordingPassIndices(value: Record<string, unknown>): void {
    const notesByClipId = value.notesByClipId;
    if (!isPlainObject(notesByClipId)) {
        return;
    }
    for (const rows of Object.values(notesByClipId)) {
        if (!Array.isArray(rows)) {
            continue;
        }
        for (const row of rows) {
            if (!isPlainObject(row) || !Object.hasOwn(row, 'recordingPassIndex')) {
                continue;
            }
            if (
                typeof row.recordingPassIndex !== 'number' ||
                !Number.isSafeInteger(row.recordingPassIndex) ||
                row.recordingPassIndex < 0
            ) {
                throw new Error('Invalid MIDI recording pass identity');
            }
        }
    }
}

export function sanitizeMidiStoreState(
    value: unknown,
    probabilitySeedFallback = LEGACY_MIDI_PROBABILITY_SEED
): MidiStoreState {
    if (!isPlainObject(value)) {
        return { ...defaultMidiStoreState, probabilitySeed: probabilitySeedFallback };
    }

    refuseMalformedRecordingPassIndices(value);

    let probabilitySeed = probabilitySeedFallback;
    let candidate = value;
    if (isValidMidiProbabilitySeed(value.probabilitySeed)) {
        probabilitySeed = value.probabilitySeed;
    } else {
        candidate = { ...value, probabilitySeed };
    }
    if (isExactMidiStoreState(candidate)) {
        return candidate;
    }

    // A value degraded through normalization keeps its stamp only when the
    // stamp itself survived validation; absence means unknown format, which the
    // migration pass resolves (and re-stamps) on the next load.
    const normalized: MidiStoreState = {
        probabilitySeed,
        notesByClipId: normalizeClipMap({
            value: candidate.notesByClipId,
            isValidRow: isValidMidiNote,
            normalizeRow: normalizeMidiNote,
        }),
        ccByClipId: normalizeClipMap({
            value: candidate.ccByClipId,
            isValidRow: isValidMidiCc,
            normalizeRow: normalizeMidiCc,
        }),
        pitchBendByClipId: normalizeClipMap({
            value: candidate.pitchBendByClipId,
            isValidRow: isValidMidiPitchBend,
            normalizeRow: normalizeMidiPitchBend,
        }),
    };
    if (isMigratedClipIdList(candidate.migratedAbsoluteNoteClipIds)) {
        normalized.migratedAbsoluteNoteClipIds = candidate.migratedAbsoluteNoteClipIds;
    }
    if (isClipRelativeFormat(candidate.noteCoordinateFormat)) {
        normalized.noteCoordinateFormat = candidate.noteCoordinateFormat;
    }
    return normalized;
}

// `trySet` is omitted rather than forwarded. Its boolean means "durable at the
// moment of the call", and this store is Automerge-backed: `set` only records a
// pending write that `preparePendingWrite` can later abandon, so the honest
// answer here is always `false`. `createStore` already reports exactly that for
// any adapter that did not opt in, which makes forwarding it a method that
// cannot tell a caller anything. Add it if a caller ever has a use for the
// answer. See #1557.
type MidiStore = Omit<Store<MidiStoreState>, 'set' | 'update' | 'trySet'> & {
    set(value: MidiStoreStateInput | null): void;
    update(updater: (current: MidiStoreState | null) => MidiStoreStateInput | null): void;
};

const runtimeMidiStore = createStore<MidiStoreState>({
    storage: createAutomergeStorage(DOC_PREFIX_ROOT, 'midi', {
        hydrateMissing: () => defaultMidiStoreState,
    }),
    initialData: defaultMidiStoreState,
    sanitize: sanitizeMidiStoreState,
});

export const midiStore: MidiStore = {
    get value(): MidiStoreState | null {
        return runtimeMidiStore.value;
    },

    set(value: MidiStoreStateInput | null): void {
        if (value === null) {
            runtimeMidiStore.set(null);
            return;
        }
        const probabilitySeedFallback = runtimeMidiStore.value?.probabilitySeed ?? LEGACY_MIDI_PROBABILITY_SEED;
        runtimeMidiStore.set(sanitizeMidiStoreState(value, probabilitySeedFallback));
    },

    update(updater: (current: MidiStoreState | null) => MidiStoreStateInput | null): void {
        midiStore.set(updater(runtimeMidiStore.value));
    },

    clear(): void {
        runtimeMidiStore.clear();
    },

    hydrate(): void {
        runtimeMidiStore.hydrate();
    },

    subscribe(callback: (value: MidiStoreState | null) => void): () => void {
        return runtimeMidiStore.subscribe(callback);
    },

    subscribeReact(listener: () => void): () => void {
        return runtimeMidiStore.subscribeReact(listener);
    },

    getSnapshot(): MidiStoreState | null {
        return runtimeMidiStore.getSnapshot();
    },
};
