import { resolveMarkerColorName } from '#/utils/markerColorPalette';
import {
    hasExactKeys,
    isInRange,
    isNonNegativeNumber,
    isNumber,
    isObj,
    isPositiveNumber,
} from '#/utils/payloadValidationPrimitives';

import { normalizeSafeProjectName } from '../../validators/normalizeSafeProjectName';

import { type OwnedPayloadValidatorPool, type PayloadOf } from './contracts';
import { payloadValidationSupport } from './payloadValidationSupport';

const { isNonEmptyString } = payloadValidationSupport;

export const timelinePayloadValidators = {
    // Marker + section
    removeMarker: (param): param is PayloadOf<'removeMarker'> =>
        isObj(param) && hasExactKeys(param, ['markerId']) && isNonEmptyString(param.markerId),
    removeSection: (param): param is PayloadOf<'removeSection'> =>
        isObj(param) && hasExactKeys(param, ['sectionId']) && isNonEmptyString(param.sectionId),
    removeTimeSignatureChange: (param): param is PayloadOf<'removeTimeSignatureChange'> =>
        isObj(param) && hasExactKeys(param, ['beat']) && isNonNegativeNumber(param.beat),

    // Time operations
    deleteTime: (param): param is PayloadOf<'deleteTime'> =>
        isObj(param) &&
        hasExactKeys(param, ['startBeat', 'endBeat']) &&
        isNonNegativeNumber(param.startBeat) &&
        isNumber(param.endBeat) &&
        param.endBeat > param.startBeat,
    insertTime: (param): param is PayloadOf<'insertTime'> =>
        isObj(param) &&
        hasExactKeys(param, ['atBeat', 'durationBeats']) &&
        isNonNegativeNumber(param.atBeat) &&
        isPositiveNumber(param.durationBeats),
    addMarker: (param): param is PayloadOf<'addMarker'> =>
        isObj(param) &&
        hasExactKeys(param, ['beat', 'name']) &&
        isNonNegativeNumber(param.beat) &&
        normalizeSafeProjectName(param.name) !== null,
    setMarkerColor: (param): param is PayloadOf<'setMarkerColor'> =>
        isObj(param) &&
        hasExactKeys(param, ['markerId', 'color']) &&
        isNonEmptyString(param.markerId) &&
        isNonEmptyString(param.color) &&
        resolveMarkerColorName(param.color) !== null,
    addSection: (param): param is PayloadOf<'addSection'> =>
        isObj(param) &&
        hasExactKeys(param, ['startBeat', 'endBeat', 'name']) &&
        isNonNegativeNumber(param.startBeat) &&
        isNumber(param.endBeat) &&
        param.endBeat > param.startBeat &&
        normalizeSafeProjectName(param.name) !== null,
    renameSection: (param): param is PayloadOf<'renameSection'> =>
        isObj(param) &&
        hasExactKeys(param, ['sectionId', 'name']) &&
        isNonEmptyString(param.sectionId) &&
        normalizeSafeProjectName(param.name) !== null,
    addTimeSignatureChange: (param): param is PayloadOf<'addTimeSignatureChange'> =>
        isObj(param) &&
        hasExactKeys(param, ['beat', 'numerator', 'denominator']) &&
        isNonNegativeNumber(param.beat) &&
        isNumber(param.numerator) &&
        Number.isInteger(param.numerator) &&
        param.numerator >= 1 &&
        param.numerator <= 32 &&
        isNumber(param.denominator) &&
        [2, 4, 8, 16].includes(param.denominator),
    addAdjustmentRegion: (param): param is PayloadOf<'addAdjustmentRegion'> =>
        isObj(param) &&
        hasExactKeys(param, ['layerId', 'startBeat', 'endBeat', 'blend', 'fadeInBeats', 'fadeOutBeats']) &&
        isNonEmptyString(param.layerId) &&
        isNonNegativeNumber(param.startBeat) &&
        isNumber(param.endBeat) &&
        param.endBeat > param.startBeat &&
        isInRange(param.blend, 0, 1) &&
        isNonNegativeNumber(param.fadeInBeats) &&
        isNonNegativeNumber(param.fadeOutBeats) &&
        param.fadeInBeats + param.fadeOutBeats <= param.endBeat - param.startBeat,
    duplicateTimeRange: (param): param is PayloadOf<'duplicateTimeRange'> =>
        isObj(param) &&
        hasExactKeys(param, ['startBeat', 'endBeat']) &&
        isNonNegativeNumber(param.startBeat) &&
        isNumber(param.endBeat) &&
        param.endBeat > param.startBeat,
} as const satisfies OwnedPayloadValidatorPool;
