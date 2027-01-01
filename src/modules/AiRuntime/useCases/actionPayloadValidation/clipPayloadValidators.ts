import { MIN_CLIP_LOOP_LENGTH_BEATS } from '#/utils/clipLoopProjection';
import { hasAdmissibleLevel, LEVEL_PAYLOAD_FIELDS } from '#/utils/levelPayloadFields';
import {
    hasExactKeys,
    hasOnlyKeys,
    isInRange,
    isNonNegativeNumber,
    isNumber,
    isObj,
    isOptionalOwn,
    isPositiveNumber,
} from '#/utils/payloadValidationPrimitives';

import { normalizeSafeProjectName } from '../../validators/normalizeSafeProjectName';

import { type OwnedPayloadValidatorPool, type PayloadOf } from './contracts';
import { payloadValidationSupport } from './payloadValidationSupport';

const { hasClipId, isString, isNonEmptyString, isOptional, isUniqueNonEmptyStringArray } = payloadValidationSupport;

function isClipMoveTarget(value: unknown): boolean {
    return (
        isObj(value) &&
        hasExactKeys(value, ['clipId', 'trackId', 'startBeat']) &&
        isNonEmptyString(value.clipId) &&
        isNonEmptyString(value.trackId) &&
        isNonNegativeNumber(value.startBeat)
    );
}

export const clipPayloadValidators = {
    // Clip lifecycle
    addClip: (param): param is PayloadOf<'addClip'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['trackId', 'startBeat', 'endBeat', 'name', 'type']) &&
        isNonEmptyString(param.trackId) &&
        isNonNegativeNumber(param.startBeat) &&
        isNumber(param.endBeat) &&
        param.endBeat > param.startBeat &&
        normalizeSafeProjectName(param.name) !== null &&
        isOptional(param.type, (value): value is 'midi' => value === 'midi'),
    removeClip: hasClipId,
    splitClip: (param): param is PayloadOf<'splitClip'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'beat']) &&
        isNonEmptyString(param.clipId) &&
        isNonNegativeNumber(param.beat),
    moveClip: (param): param is PayloadOf<'moveClip'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'trackId', 'startBeat']) &&
        isNonEmptyString(param.clipId) &&
        isNonEmptyString(param.trackId) &&
        isNonNegativeNumber(param.startBeat),
    duplicateClip: hasClipId,
    drawClip: (param): param is PayloadOf<'drawClip'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'startBeat', 'endBeat', 'name', 'type', 'ripple']) &&
        isNonEmptyString(param.trackId) &&
        isNonNegativeNumber(param.startBeat) &&
        isNumber(param.endBeat) &&
        param.endBeat > param.startBeat &&
        normalizeSafeProjectName(param.name) !== null &&
        (param.type === 'audio' || param.type === 'midi') &&
        param.ripple === false,
    duplicateClipAt: (param): param is PayloadOf<'duplicateClipAt'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['clipId', 'destinationTrackId', 'startBeat']) &&
        isNonEmptyString(param.clipId) &&
        isNonEmptyString(param.destinationTrackId) &&
        isNonNegativeNumber(param.startBeat),
    moveClips: (param): param is PayloadOf<'moveClips'> =>
        isObj(param) &&
        hasExactKeys(param, ['moves', 'ripple']) &&
        Array.isArray(param.moves) &&
        param.moves.length > 0 &&
        param.moves.every(isClipMoveTarget) &&
        param.ripple === false,

    // Clip state
    trimClipStart: (param): param is PayloadOf<'trimClipStart'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'newStartBeat']) &&
        isNonEmptyString(param.clipId) &&
        isNonNegativeNumber(param.newStartBeat),
    trimClipEnd: (param): param is PayloadOf<'trimClipEnd'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'newEndBeat']) &&
        isNonEmptyString(param.clipId) &&
        isPositiveNumber(param.newEndBeat),
    setClipFade: (param): param is PayloadOf<'setClipFade'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'fadeInBeats', 'fadeOutBeats']) &&
        isNonEmptyString(param.clipId) &&
        isNonNegativeNumber(param.fadeInBeats) &&
        isNonNegativeNumber(param.fadeOutBeats),
    setClipGain: (param): param is PayloadOf<'setClipGain'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['clipId', 'gain', 'gainDb', 'deltaDb']) &&
        isNonEmptyString(param.clipId) &&
        hasAdmissibleLevel(param, LEVEL_PAYLOAD_FIELDS.setClipGain),
    setClipColor: (param): param is PayloadOf<'setClipColor'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'color']) &&
        isNonEmptyString(param.clipId) &&
        isString(param.color) &&
        /^#[\dA-Fa-f]{6}$/.test(param.color),
    lockClip: (param): param is PayloadOf<'lockClip'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'locked']) &&
        isNonEmptyString(param.clipId) &&
        typeof param.locked === 'boolean',
    muteClip: (param): param is PayloadOf<'muteClip'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'muted']) &&
        isNonEmptyString(param.clipId) &&
        typeof param.muted === 'boolean',
    renameClip: (param): param is PayloadOf<'renameClip'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'name']) &&
        isNonEmptyString(param.clipId) &&
        normalizeSafeProjectName(param.name) !== null,
    setClipLoop: (param): param is PayloadOf<'setClipLoop'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'enabled']) &&
        isNonEmptyString(param.clipId) &&
        typeof param.enabled === 'boolean',
    setClipLoopLength: (param): param is PayloadOf<'setClipLoopLength'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'loopLength']) &&
        isNonEmptyString(param.clipId) &&
        isNumber(param.loopLength) &&
        param.loopLength >= MIN_CLIP_LOOP_LENGTH_BEATS,
    setClipStretchMode: (param): param is PayloadOf<'setClipStretchMode'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'mode']) &&
        isNonEmptyString(param.clipId) &&
        (param.mode === 'off' || param.mode === 'repitch' || param.mode === 'timestretch'),
    setClipStretchRatio: (param): param is PayloadOf<'setClipStretchRatio'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'ratio']) &&
        isNonEmptyString(param.clipId) &&
        isInRange(param.ratio, 0.25, 4),
    fitClipToBeats: (param): param is PayloadOf<'fitClipToBeats'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'targetBeats']) &&
        isNonEmptyString(param.clipId) &&
        isPositiveNumber(param.targetBeats),
    duplicateClipToNextBar: hasClipId,
    normalizeClip: (param): param is PayloadOf<'normalizeClip'> => {
        if (
            !isObj(param) ||
            !hasOnlyKeys(param, ['clipId', 'mode', 'targetDb']) ||
            !Object.hasOwn(param, 'clipId') ||
            !isNonEmptyString(param.clipId)
        ) {
            return false;
        }
        const hasMode = Object.hasOwn(param, 'mode');
        const mode = hasMode ? param.mode : 'peak';
        if (mode !== 'peak' && mode !== 'rms' && mode !== 'lufs') {
            return false;
        }
        const hasTargetDb = Object.hasOwn(param, 'targetDb');
        if (mode === 'peak') {
            return !hasTargetDb;
        }
        return !hasTargetDb || isInRange(param.targetDb, -60, 0);
    },
    reverseClip: hasClipId,
    glueClips: (param): param is PayloadOf<'glueClips'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipIds']) &&
        isUniqueNonEmptyStringArray(param.clipIds) &&
        param.clipIds.length === 2,
    nudgeClip: (param): param is PayloadOf<'nudgeClip'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'beats']) &&
        isNonEmptyString(param.clipId) &&
        isNumber(param.beats) &&
        param.beats !== 0,
    slipClipContent: (param): param is PayloadOf<'slipClipContent'> =>
        isObj(param) &&
        hasExactKeys(param, ['clipId', 'clipType', 'offset']) &&
        isNonEmptyString(param.clipId) &&
        (param.clipType === 'audio' || param.clipType === 'midi') &&
        isNumber(param.offset),
    crossfadeClips: (param): param is PayloadOf<'crossfadeClips'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['clipAId', 'clipBId', 'durationBeats']) &&
        isNonEmptyString(param.clipAId) &&
        isNonEmptyString(param.clipBId) &&
        param.clipAId !== param.clipBId &&
        isOptional(param.durationBeats, isNonNegativeNumber),
    // A provider names the clip and the detection settings; the plan is application-materialized.
    stripSilence: (param): param is PayloadOf<'stripSilence'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['clipId', 'threshold', 'minDuration']) &&
        isNonEmptyString(param.clipId) &&
        isOptionalOwn(param, 'threshold', (value): value is number => isInRange(value, -96, 0)) &&
        isOptionalOwn(param, 'minDuration', (value): value is number => isPositiveNumber(value) && value <= 16),
} as const satisfies OwnedPayloadValidatorPool;
