import { isNormalizedFadeGain, PARTIAL_FADE_ENDPOINT_KEYS } from '#/utils/clipFadeEnvelope';
import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { hasExactAudioSourceFields } from '#/utils/hasExactAudioSourceFields';
import { isRecord } from '#/utils/structuralEquality';

type RestorePayload = Extract<AppAction, { type: 'restoreReversedClip' }>['payload'];

const AUDIO_SOURCE_KEYS = [
    'audioOffsetSeconds',
    'audioUnwrappedOffsetSeconds',
    'audioLoopStartSeconds',
    'audioLoopPassEntrySeconds',
    'audioLoopPassOriginBeat',
] as const;

const AUDIO_SOURCE_PROVENANCE_KEYS = [
    'audioUnwrappedOffsetSeconds',
    'audioLoopStartSeconds',
    'audioLoopPassEntrySeconds',
    'audioLoopPassOriginBeat',
] as const;

const RESTAMPED_SOURCE_SECONDS_KEYS = [
    'audioUnwrappedOffsetSeconds',
    'audioLoopStartSeconds',
    'audioLoopPassEntrySeconds',
] as const;

function readRestore(action: AppAction | null | undefined): RestorePayload | null {
    return action?.type === 'restoreReversedClip' ? action.payload : null;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isBeatAliasCapture(value: unknown): value is { present: false } | { present: true; value: number } {
    if (!isRecord(value) || typeof value.present !== 'boolean') {
        return false;
    }
    if (!value.present) {
        return Object.keys(value).length === 1;
    }
    return Object.keys(value).length === 2 && isFiniteNumber(value.value);
}

/** The undo guards on the reversed buffer and puts the original back; the redo is that swap the other way. */
function swapsBuffers(inverse: RestorePayload, redo: RestorePayload, reversedBufferId: string): boolean {
    return (
        inverse.expectedAudioBufferId === reversedBufferId &&
        redo.audioBufferId === reversedBufferId &&
        inverse.audioBufferId.length > 0 &&
        inverse.audioBufferId !== reversedBufferId &&
        redo.expectedAudioBufferId === inverse.audioBufferId
    );
}

/** The redo names what the forward run wrote: the suffixed name and the fades traded places. */
function mirrorsNameAndFades(inverse: RestorePayload, redo: RestorePayload): boolean {
    return (
        redo.name === `${inverse.name} (reversed)` &&
        redo.fadeInBeats === inverse.fadeOutBeats &&
        redo.fadeOutBeats === inverse.fadeInBeats
    );
}

/** The redo mirrors any captured micro-fade edge flags; both absent stays valid for legacy/unflagged entries. */
function mirrorsSkipMicroFadeCapture(inverse: RestorePayload, redo: RestorePayload): boolean {
    const inverseCapture = inverse.skipMicroFadeCapture;
    const redoCapture = redo.skipMicroFadeCapture;
    if (inverseCapture === undefined && redoCapture === undefined) {
        return true;
    }
    if (inverseCapture === undefined || redoCapture === undefined) {
        return false;
    }
    return redoCapture.in === inverseCapture.out && redoCapture.out === inverseCapture.in;
}

function isValidPartialFadeCapture(value: unknown): value is NonNullable<RestorePayload['partialFadeCapture']> {
    if (!isRecord(value)) {
        return false;
    }
    const allowedKeys: ReadonlySet<string> = new Set(PARTIAL_FADE_ENDPOINT_KEYS);
    return Object.entries(value).every(
        ([key, entry]) => allowedKeys.has(key) && (entry === undefined || isNormalizedFadeGain(entry))
    );
}

/** The redo mirrors any captured partial fade endpoints; both absent stays valid for legacy/unflagged entries. */
function mirrorsPartialFadeCapture(inverse: RestorePayload, redo: RestorePayload): boolean {
    const inverseCapture = inverse.partialFadeCapture;
    const redoCapture = redo.partialFadeCapture;
    if (inverseCapture === undefined && redoCapture === undefined) {
        return true;
    }
    if (!isValidPartialFadeCapture(inverseCapture) || !isValidPartialFadeCapture(redoCapture)) {
        return false;
    }
    return (
        redoCapture.fadeInStartGain === inverseCapture.fadeOutEndGain &&
        redoCapture.fadeInEndGain === inverseCapture.fadeOutStartGain &&
        redoCapture.fadeOutStartGain === inverseCapture.fadeInEndGain &&
        redoCapture.fadeOutEndGain === inverseCapture.fadeInStartGain
    );
}

function matchesLegacyOffset(inverse: RestorePayload, redo: RestorePayload): boolean {
    const hasInverseLegacy = Object.hasOwn(inverse, 'audioOffsetBeats');
    const hasRedoLegacy = Object.hasOwn(redo, 'audioOffsetBeats');
    if (hasInverseLegacy !== hasRedoLegacy) {
        return false;
    }
    return !hasInverseLegacy || (isFiniteNumber(inverse.audioOffsetBeats) && isFiniteNumber(redo.audioOffsetBeats));
}

/**
 * Modern entries record `audioOffsetBeatsCapture` on both legs (redo always present);
 * legacy entries either omit both offset fields on both legs or carry numeric `audioOffsetBeats` on both.
 * Mixing capture and legacy, or recording either on only one leg, is rejected.
 */
function matchesAudioOffsetBeats(inverse: RestorePayload, redo: RestorePayload): boolean {
    const hasInverseCapture = Object.hasOwn(inverse, 'audioOffsetBeatsCapture');
    const hasRedoCapture = Object.hasOwn(redo, 'audioOffsetBeatsCapture');
    if (!hasInverseCapture && !hasRedoCapture) {
        return matchesLegacyOffset(inverse, redo);
    }
    const hasLegacy = Object.hasOwn(inverse, 'audioOffsetBeats') || Object.hasOwn(redo, 'audioOffsetBeats');
    if (hasLegacy || !hasInverseCapture || !hasRedoCapture) {
        return false;
    }
    return (
        isBeatAliasCapture(inverse.audioOffsetBeatsCapture) &&
        isBeatAliasCapture(redo.audioOffsetBeatsCapture) &&
        redo.audioOffsetBeatsCapture.present
    );
}

function isExactAudioSource(value: unknown): value is NonNullable<RestorePayload['audioSource']> {
    if (!isRecord(value) || !hasExactAudioSourceFields(value)) {
        return false;
    }
    const allowedKeys: ReadonlySet<string> = new Set(AUDIO_SOURCE_KEYS);
    if (!Object.keys(value).every((key) => allowedKeys.has(key))) {
        return false;
    }
    return Object.hasOwn(value, 'audioOffsetSeconds') && isFiniteNumber(value.audioOffsetSeconds);
}

function matchesAudioSourceProvenance(
    inverseSource: NonNullable<RestorePayload['audioSource']>,
    redoSource: NonNullable<RestorePayload['audioSource']>
): boolean {
    return AUDIO_SOURCE_PROVENANCE_KEYS.every(
        (key) => Object.hasOwn(inverseSource, key) === Object.hasOwn(redoSource, key)
    );
}

function matchesRedoRestamp(redo: RestorePayload, redoSource: NonNullable<RestorePayload['audioSource']>): boolean {
    for (const key of RESTAMPED_SOURCE_SECONDS_KEYS) {
        if (Object.hasOwn(redoSource, key) && redoSource[key] !== redoSource.audioOffsetSeconds) {
            return false;
        }
    }
    if (!Object.hasOwn(redoSource, 'audioLoopPassOriginBeat')) {
        return true;
    }
    return redo.loopOriginBeat === undefined || redoSource.audioLoopPassOriginBeat === redo.loopOriginBeat;
}

/**
 * Canonical source state is either absent on both legs or present with exact matching provenance keys;
 * redo restamps every present provenance second field to its `audioOffsetSeconds` and matches `loopOriginBeat`.
 */
function matchesAudioSource(inverse: RestorePayload, redo: RestorePayload): boolean {
    const hasInverse = Object.hasOwn(inverse, 'audioSource');
    const hasRedo = Object.hasOwn(redo, 'audioSource');
    if (!hasInverse && !hasRedo) {
        return true;
    }
    if (!hasInverse || !hasRedo) {
        return false;
    }
    const inverseSource = inverse.audioSource;
    const redoSource = redo.audioSource;
    if (!isExactAudioSource(inverseSource) || !isExactAudioSource(redoSource)) {
        return false;
    }
    return matchesAudioSourceProvenance(inverseSource, redoSource) && matchesRedoRestamp(redo, redoSource);
}

function matchesLoopOriginBeat(inverse: RestorePayload, redo: RestorePayload): boolean {
    const hasInverse = Object.hasOwn(inverse, 'loopOriginBeat');
    const hasRedo = Object.hasOwn(redo, 'loopOriginBeat');
    if (hasInverse !== hasRedo) {
        return false;
    }
    return !hasInverse || (isFiniteNumber(inverse.loopOriginBeat) && isFiniteNumber(redo.loopOriginBeat));
}

/** Reverse clears pitch analysis, so only the inverse leg may carry `blobs` or `contour`. */
function hasUndoOnlyAnalysis(redo: RestorePayload): boolean {
    return !Object.hasOwn(redo, 'blobs') && !Object.hasOwn(redo, 'contour');
}

function matchesRestorePair(
    clipId: string,
    reversedBufferId: string,
    inverse: RestorePayload,
    redo: RestorePayload
): boolean {
    return (
        inverse.clipId === clipId &&
        redo.clipId === clipId &&
        swapsBuffers(inverse, redo, reversedBufferId) &&
        mirrorsNameAndFades(inverse, redo) &&
        matchesAudioOffsetBeats(inverse, redo) &&
        matchesAudioSource(inverse, redo) &&
        matchesLoopOriginBeat(inverse, redo) &&
        hasUndoOnlyAnalysis(redo) &&
        mirrorsSkipMicroFadeCapture(inverse, redo) &&
        mirrorsPartialFadeCapture(inverse, redo)
    );
}

/**
 * A saved reverse is replayable only when its undo puts back the buffer the clip held, guarded on the
 * reversed buffer the forward run minted, and its redo is the same swap in the other direction, all on
 * one clip. A leg guarded on another buffer would overwrite a newer edit, and a leg naming another clip
 * would swap audio the action never touched.
 */
export function isReverseClipSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'reverseClip') {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    const { clipId, reversedBufferId } = entry.action.payload;
    const inverse = readRestore(entry.inverseAction);
    const redo = readRestore(entry.redoAction);
    if (inverse === null || redo === null || reversedBufferId === undefined || reversedBufferId.length === 0) {
        return false;
    }
    return matchesRestorePair(clipId, reversedBufferId, inverse, redo);
}
