import { hasAdmissibleLevel, LEVEL_PAYLOAD_FIELDS } from '#/utils/levelPayloadFields';
import {
    hasExactKeys,
    hasOnlyKeys,
    isInRange,
    isObj,
    isOptionalOwn,
} from '#/utils/payloadValidationPrimitives';

import { normalizeSafeProjectName } from '../../validators/normalizeSafeProjectName';

import { type OwnedPayloadValidatorPool, type PayloadOf } from './contracts';
import { payloadValidationSupport } from './payloadValidationSupport';

const { isNonEmptyString, isOptional } = payloadValidationSupport;

export const mixPayloadValidators = {
    // Transport (pre-existing range checks from §91)
    // `setMasterGain`'s `gain` is the same linear-amplitude fraction as
    // `setTrackGain`'s, not the transport store's 0–100 `masterGain` percent
    // field — `handleSetMasterGain` multiplies it by 100 before writing that
    // field, and its own `isNoop` check divides back down to compare against
    // this same fraction. The ceiling here is therefore `FADER_MAX_GAIN`
    // (≈1.9953), the fraction that maps to the percent field's own
    // `MAX_MASTER_GAIN` ceiling, not `MAX_MASTER_GAIN` itself.
    setMasterGain: (param): param is PayloadOf<'setMasterGain'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['gain', 'gainDb', 'deltaDb']) &&
        hasAdmissibleLevel(param, LEVEL_PAYLOAD_FIELDS.setMasterGain),

    // Sidechain routing
    addSidechainRoute: (param): param is PayloadOf<'addSidechainRoute'> =>
        isObj(param) &&
        (hasExactKeys(param, ['sourceTrackId', 'targetTrackId']) ||
            hasExactKeys(param, ['sourceTrackId', 'targetTrackId', 'targetDeviceId'])) &&
        isNonEmptyString(param.sourceTrackId) &&
        isNonEmptyString(param.targetTrackId) &&
        isOptional(param.targetDeviceId, isNonEmptyString) &&
        param.sourceTrackId !== param.targetTrackId,
    removeSidechainRoute: (param): param is PayloadOf<'removeSidechainRoute'> =>
        isObj(param) &&
        hasExactKeys(param, ['sourceTrackId', 'targetTrackId']) &&
        isNonEmptyString(param.sourceTrackId) &&
        isNonEmptyString(param.targetTrackId) &&
        param.sourceTrackId !== param.targetTrackId,

    // Bus / folder / send
    createBus: (param): param is PayloadOf<'createBus'> =>
        isObj(param) && hasExactKeys(param, ['name']) && normalizeSafeProjectName(param.name) !== null,
    setSend: (param): param is PayloadOf<'setSend'> =>
        isObj(param) &&
        hasOnlyKeys(param, [
            'trackId',
            'busId',
            'level',
            'levelDb',
            'deltaDb',
            'preFader',
            'expectedLevel',
            'expectedPreFader',
        ]) &&
        Object.hasOwn(param, 'trackId') &&
        Object.hasOwn(param, 'busId') &&
        isNonEmptyString(param.trackId) &&
        isNonEmptyString(param.busId) &&
        param.trackId !== param.busId &&
        hasAdmissibleLevel(param, LEVEL_PAYLOAD_FIELDS.setSend) &&
        isOptionalOwn(param, 'preFader', (value): value is boolean => typeof value === 'boolean') &&
        isOptionalOwn(param, 'expectedLevel', (value): value is number => isInRange(value, 0, 1)) &&
        isOptionalOwn(param, 'expectedPreFader', (value): value is boolean => typeof value === 'boolean'),
    addSend: (param): param is PayloadOf<'addSend'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['trackId', 'busId', 'level', 'levelDb', 'deltaDb', 'preFader', 'expectedAbsent']) &&
        Object.hasOwn(param, 'trackId') &&
        Object.hasOwn(param, 'busId') &&
        isNonEmptyString(param.trackId) &&
        isNonEmptyString(param.busId) &&
        param.trackId !== param.busId &&
        hasAdmissibleLevel(param, LEVEL_PAYLOAD_FIELDS.addSend) &&
        isOptionalOwn(param, 'preFader', (value): value is boolean => typeof value === 'boolean') &&
        isOptionalOwn(param, 'expectedAbsent', (value): value is true => value === true),
    removeSend: (param): param is PayloadOf<'removeSend'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['trackId', 'busId', 'expectedLevel', 'expectedPreFader']) &&
        Object.hasOwn(param, 'trackId') &&
        Object.hasOwn(param, 'busId') &&
        isNonEmptyString(param.trackId) &&
        isNonEmptyString(param.busId) &&
        param.trackId !== param.busId &&
        isOptionalOwn(param, 'expectedLevel', (value): value is number => isInRange(value, 0, 1)) &&
        isOptionalOwn(param, 'expectedPreFader', (value): value is boolean => typeof value === 'boolean'),

    // CV / VCA
    setTrackVca: (param): param is PayloadOf<'setTrackVca'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'vcaTrackId']) &&
        isNonEmptyString(param.trackId) &&
        (param.vcaTrackId === null || isNonEmptyString(param.vcaTrackId)),
} as const satisfies OwnedPayloadValidatorPool;
