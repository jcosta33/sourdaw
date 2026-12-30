import {
    hasExactKeys,
    hasNoPayload,
    hasOnlyKeys,
    isInRange,
    isNonNegativeNumber,
    isNumber,
    isObj,
    isOptionalOwn,
    isPositiveNumber,
} from '#/utils/payloadValidationPrimitives';

import { isMidiNoteEditProposal } from '../../transformers/isMidiNoteEditProposal';

import { type OwnedPayloadValidatorPool, type PayloadOf } from './contracts';
import { payloadValidationSupport } from './payloadValidationSupport';

const { isString, isNonEmptyString, isNonEmptyStringArray, isOptional } = payloadValidationSupport;

const VELOCITY_CURVE_NAMES = new Set(['linear', 'exponential', 'logarithmic', 's-curve', 'compress', 'expand']);

function isVelocityCurve(value: unknown): value is string {
    return isString(value) && VELOCITY_CURVE_NAMES.has(value);
}

function isMidiVelocity(value: unknown): value is number {
    return isInRange(value, 1, 127) && Number.isInteger(value);
}

const CHORD_QUALITY_NAMES: Readonly<Record<string, true>> = {
    major: true,
    minor: true,
    dim: true,
    aug: true,
    sus2: true,
    sus4: true,
    '7': true,
    maj7: true,
    min7: true,
    dim7: true,
    aug7: true,
    '6': true,
    min6: true,
    '9': true,
    add9: true,
    min9: true,
    '7sus4': true,
};

function isAddNotesNote(param: unknown): param is PayloadOf<'addNotes'>['notes'][number] {
    return (
        isObj(param) &&
        hasOnlyKeys(param, ['pitch', 'startBeat', 'duration', 'velocity']) &&
        Object.hasOwn(param, 'pitch') &&
        Object.hasOwn(param, 'startBeat') &&
        Object.hasOwn(param, 'duration') &&
        isInRange(param.pitch, 0, 127) &&
        isNonNegativeNumber(param.startBeat) &&
        isPositiveNumber(param.duration) &&
        isOptional(param.velocity, (value): value is number => isInRange(value, 1, 127))
    );
}

function isArpeggiatePattern(value: unknown): boolean {
    return (
        value === undefined ||
        value === 'up' ||
        value === 'down' ||
        value === 'updown' ||
        value === 'downup' ||
        value === 'random'
    );
}

function isArpeggiateRate(value: unknown): boolean {
    return value === undefined || value === 4 || value === 8 || value === 16 || value === 32;
}

function isArpeggiateOctaves(value: unknown): boolean {
    return value === undefined || (Number.isInteger(value) && isInRange(value, 1, 4));
}

function isArpeggiateGate(value: unknown): boolean {
    return value === undefined || isInRange(value, 1, 100);
}

export const midiPayloadValidators = {
    // MIDI note batch ops
    quantizeNotes: (param): param is PayloadOf<'quantizeNotes'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['clipId', 'gridSize', 'noteIds']) &&
        Object.hasOwn(param, 'clipId') &&
        Object.hasOwn(param, 'gridSize') &&
        isNonEmptyString(param.clipId) &&
        isPositiveNumber(param.gridSize) &&
        param.gridSize <= 64 &&
        isOptionalOwn(param, 'noteIds', isNonEmptyStringArray),
    editMidiNotes: isMidiNoteEditProposal,
    removeShortMidiOverlaps: (param): param is PayloadOf<'removeShortMidiOverlaps'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'maximumOverlapMs']) &&
        isNonEmptyString(param.clipId) &&
        isPositiveNumber(param.maximumOverlapMs) &&
        param.maximumOverlapMs <= 1_000,
    createDrumPreviewBranches: (param): param is PayloadOf<'createDrumPreviewBranches'> =>
        isObj(param) &&
        hasExactKeys(param, ['sectionId', 'candidateCount', 'varyingRoles']) &&
        isNonEmptyString(param.sectionId) &&
        param.candidateCount === 3 &&
        Array.isArray(param.varyingRoles) &&
        param.varyingRoles.length === 2 &&
        param.varyingRoles[0] === 'snare' &&
        param.varyingRoles[1] === 'hi-hat',
    copyMidiArticulations: (param): param is PayloadOf<'copyMidiArticulations'> =>
        isObj(param) &&
        hasExactKeys(param, ['sourceClipId', 'targetClipId']) &&
        isNonEmptyString(param.sourceClipId) &&
        isNonEmptyString(param.targetClipId) &&
        param.sourceClipId !== param.targetClipId,
    transposeNotes: (param): param is PayloadOf<'transposeNotes'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['clipId', 'semitones', 'noteIds']) &&
        Object.hasOwn(param, 'clipId') &&
        Object.hasOwn(param, 'semitones') &&
        isNonEmptyString(param.clipId) &&
        isInRange(param.semitones, -127, 127) &&
        Number.isInteger(param.semitones) &&
        param.semitones !== 0 &&
        isOptionalOwn(param, 'noteIds', isNonEmptyStringArray),
    invertNotes: (param): param is PayloadOf<'invertNotes'> =>
        isObj(param) && hasExactKeys(param, ['clipId']) && isNonEmptyString(param.clipId),
    retrogradeNotes: (param): param is PayloadOf<'retrogradeNotes'> =>
        isObj(param) && hasExactKeys(param, ['clipId']) && isNonEmptyString(param.clipId),
    quantizeNoteLengths: (param): param is PayloadOf<'quantizeNoteLengths'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['clipId', 'gridSize', 'noteIds']) &&
        Object.hasOwn(param, 'clipId') &&
        Object.hasOwn(param, 'gridSize') &&
        isNonEmptyString(param.clipId) &&
        isInRange(param.gridSize, 0.03125, 64) &&
        isOptionalOwn(param, 'noteIds', isNonEmptyStringArray),
    scaleAllVelocities: (param): param is PayloadOf<'scaleAllVelocities'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'factor']) &&
        isNonEmptyString(param.clipId) &&
        isPositiveNumber(param.factor) &&
        param.factor <= 16 &&
        param.factor !== 1,
    setAllVelocities: (param): param is PayloadOf<'setAllVelocities'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'velocity']) &&
        isNonEmptyString(param.clipId) &&
        isInRange(param.velocity, 1, 127) &&
        Number.isInteger(param.velocity),

    // MIDI-note ops (non-destructive enough: they're scoped by clipId on the handler)
    humanizeNotes: (param): param is PayloadOf<'humanizeNotes'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['clipId', 'amount', 'velocityAmount', 'seed']) &&
        Object.hasOwn(param, 'clipId') &&
        Object.hasOwn(param, 'amount') &&
        isNonEmptyString(param.clipId) &&
        isInRange(param.amount, 0, 1) &&
        isOptionalOwn(param, 'velocityAmount', (value): value is number => isInRange(value, 0, 1)) &&
        isOptionalOwn(param, 'seed', isNumber),
    scaleVelocities: (param): param is PayloadOf<'scaleVelocities'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['clipId', 'curve', 'minVelocity', 'maxVelocity']) &&
        Object.hasOwn(param, 'clipId') &&
        Object.hasOwn(param, 'curve') &&
        isNonEmptyString(param.clipId) &&
        isVelocityCurve(param.curve) &&
        isOptionalOwn(param, 'minVelocity', isMidiVelocity) &&
        isOptionalOwn(param, 'maxVelocity', isMidiVelocity) &&
        (param.minVelocity ?? 1) <= (param.maxVelocity ?? 127),
    addNotes: (param): param is PayloadOf<'addNotes'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'notes']) &&
        isNonEmptyString(param.clipId) &&
        Array.isArray(param.notes) &&
        param.notes.length > 0 &&
        param.notes.every(isAddNotesNote),
    arpeggiate: (param): param is PayloadOf<'arpeggiate'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['clipId', 'pattern', 'rate', 'octaves', 'gate']) &&
        isNonEmptyString(param.clipId) &&
        isArpeggiatePattern(param.pattern) &&
        isArpeggiateRate(param.rate) &&
        isArpeggiateOctaves(param.octaves) &&
        isArpeggiateGate(param.gate),

    // Chord track
    addChordEvent: (param): param is PayloadOf<'addChordEvent'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['beat', 'root', 'quality', 'duration', 'eventId']) &&
        Object.hasOwn(param, 'beat') &&
        Object.hasOwn(param, 'root') &&
        Object.hasOwn(param, 'quality') &&
        isNonNegativeNumber(param.beat) &&
        isInRange(param.root, 0, 11) &&
        Number.isInteger(param.root) &&
        isString(param.quality) &&
        Object.hasOwn(CHORD_QUALITY_NAMES, param.quality) &&
        isOptionalOwn(param, 'duration', (value): value is number => isNumber(value) && value >= 0.25) &&
        isOptionalOwn(param, 'eventId', isNonEmptyString),
    clearChordTrack: hasNoPayload,
    toggleChordTrack: (param): param is PayloadOf<'toggleChordTrack'> =>
        isObj(param) && hasExactKeys(param, ['enabled']) && typeof param.enabled === 'boolean',
} as const satisfies OwnedPayloadValidatorPool;
