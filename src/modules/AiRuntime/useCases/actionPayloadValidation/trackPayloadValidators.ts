import { countCodePoints } from '#/utils/countCodePoints';
import { hasAdmissibleLevel, LEVEL_PAYLOAD_FIELDS } from '#/utils/levelPayloadFields';
import {
    hasExactKeys,
    hasNoPayload,
    hasOnlyKeys,
    isInRange,
    isNonNegativeNumber,
    isObj,
    isOptionalOwn,
} from '#/utils/payloadValidationPrimitives';
import { MAX_TRACK_NOTES_LENGTH } from '#/utils/trackNotesLimits';

import { type OwnedPayloadValidatorPool, type PayloadOf } from './contracts';
import { payloadValidationSupport } from './payloadValidationSupport';

const { isString, isNonEmptyString, isOptional } = payloadValidationSupport;

function hasTrackId(param: unknown): param is { trackId: string } {
    return isObj(param) && isString(param.trackId);
}

const STEM_IMPORT_ROLES = new Set([
    'kick',
    'snare',
    'hi-hat',
    'tom',
    'percussion',
    'bass',
    'guitar-left',
    'guitar-right',
    'keys',
    'synth',
    'lead-vocal',
    'backing-vocal',
    'fx',
    'other',
]);

function isStemImportAssignment(value: unknown): boolean {
    return (
        isObj(value) &&
        hasExactKeys(value, ['stemId', 'role']) &&
        isNonEmptyString(value.stemId) &&
        isNonEmptyString(value.role) &&
        STEM_IMPORT_ROLES.has(value.role)
    );
}

function isSafeTrackColor(value: unknown): value is string {
    return isString(value) && /^#[\dA-Fa-f]{6}$/.test(value);
}

export const trackPayloadValidators = {
    // Track lifecycle
    importStemSet: (param): param is PayloadOf<'importStemSet'> =>
        isObj(param) &&
        hasExactKeys(param, ['selectionId', 'groupName', 'stems']) &&
        isNonEmptyString(param.selectionId) &&
        isNonEmptyString(param.groupName) &&
        param.groupName.length <= 80 &&
        Array.isArray(param.stems) &&
        param.stems.length >= 2 &&
        param.stems.length <= 32 &&
        param.stems.every(isStemImportAssignment),
    addTrack: (param): param is PayloadOf<'addTrack'> =>
        isObj(param) && (param.name === undefined || isString(param.name)) && isString(param.kind),
    removeTrack: (param): param is PayloadOf<'removeTrack'> =>
        isObj(param) &&
        hasOnlyKeys(param, [
            'trackId',
            'expectedKind',
            'expectedMuted',
            'expectedClipIds',
            'expectedAlternativeClipIds',
            'expectedVcaGroupId',
        ]) &&
        Object.hasOwn(param, 'trackId') &&
        isNonEmptyString(param.trackId) &&
        isOptional(
            param.expectedKind,
            (value): value is NonNullable<PayloadOf<'removeTrack'>['expectedKind']> =>
                value === 'audio' ||
                value === 'midi' ||
                value === 'bus' ||
                value === 'master' ||
                value === 'folder' ||
                value === 'vca'
        ) &&
        isOptional(param.expectedMuted, (value): value is boolean => typeof value === 'boolean') &&
        isOptional(
            param.expectedClipIds,
            (value): value is readonly string[] => Array.isArray(value) && value.every(isNonEmptyString)
        ) &&
        isOptional(
            param.expectedAlternativeClipIds,
            (value): value is readonly string[] => Array.isArray(value) && value.every(isNonEmptyString)
        ) &&
        isOptional(
            param.expectedVcaGroupId,
            (value): value is string | null => value === null || isNonEmptyString(value)
        ),
    renameTrack: (param): param is PayloadOf<'renameTrack'> =>
        isObj(param) && isString(param.trackId) && isString(param.name),
    duplicateTrack: hasTrackId,
    unfreezeTrack: hasTrackId,

    // Track state
    selectTrack: 'unchecked',
    muteTrack: (param): param is PayloadOf<'muteTrack'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'muted']) &&
        isNonEmptyString(param.trackId) &&
        typeof param.muted === 'boolean',
    soloTrack: (param): param is PayloadOf<'soloTrack'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'soloed']) &&
        isNonEmptyString(param.trackId) &&
        typeof param.soloed === 'boolean',
    // Lane ownership and expected selection are internal replay metadata, not provider arguments.
    selectTake: (param): param is PayloadOf<'selectTake'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'takeId']) &&
        isNonEmptyString(param.trackId) &&
        isNonEmptyString(param.takeId),
    setSoloSafe: (param): param is PayloadOf<'setSoloSafe'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'soloSafe']) &&
        isNonEmptyString(param.trackId) &&
        typeof param.soloSafe === 'boolean',
    armTrack: (param): param is PayloadOf<'armTrack'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'armed']) &&
        isNonEmptyString(param.trackId) &&
        typeof param.armed === 'boolean',
    reorderTrack: (param): param is PayloadOf<'reorderTrack'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'newIndex']) &&
        isNonEmptyString(param.trackId) &&
        isNonNegativeNumber(param.newIndex) &&
        Number.isInteger(param.newIndex),
    setTrackGain: (param): param is PayloadOf<'setTrackGain'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['trackId', 'gain', 'gainDb', 'deltaDb']) &&
        isNonEmptyString(param.trackId) &&
        hasAdmissibleLevel(param, LEVEL_PAYLOAD_FIELDS.setTrackGain),
    setTrackPan: (param): param is PayloadOf<'setTrackPan'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'pan']) &&
        isNonEmptyString(param.trackId) &&
        isInRange(param.pan, -50, 50),
    setTrackColor: (param): param is PayloadOf<'setTrackColor'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'color']) &&
        isNonEmptyString(param.trackId) &&
        isSafeTrackColor(param.color),
    setTrackOutput: (param): param is PayloadOf<'setTrackOutput'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['trackId', 'outputId', 'expectedOutputId']) &&
        Object.hasOwn(param, 'trackId') &&
        Object.hasOwn(param, 'outputId') &&
        isNonEmptyString(param.trackId) &&
        isNonEmptyString(param.outputId) &&
        param.trackId !== param.outputId &&
        isOptionalOwn(param, 'expectedOutputId', isNonEmptyString),
    setTrackNotes: (param): param is PayloadOf<'setTrackNotes'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'notes']) &&
        isNonEmptyString(param.trackId) &&
        typeof param.notes === 'string' &&
        countCodePoints(param.notes) <= MAX_TRACK_NOTES_LENGTH,
    hideTrack: (param): param is PayloadOf<'hideTrack'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'hidden']) &&
        isNonEmptyString(param.trackId) &&
        typeof param.hidden === 'boolean',
    disableTrack: (param): param is PayloadOf<'disableTrack'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'disabled']) &&
        isNonEmptyString(param.trackId) &&
        typeof param.disabled === 'boolean',
    foldTrack: (param): param is PayloadOf<'foldTrack'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'folded']) &&
        isNonEmptyString(param.trackId) &&
        typeof param.folded === 'boolean',
    clearSolos: hasNoPayload,
} as const satisfies OwnedPayloadValidatorPool;
