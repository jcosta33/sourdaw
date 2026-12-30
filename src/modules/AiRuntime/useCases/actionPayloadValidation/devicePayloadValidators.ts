import { normalizeDeviceParameterValueUnit } from '#/utils/deviceParameterValueUnit';
import {
    hasExactKeys,
    hasOnlyKeys,
    isNumber,
    isObj,
} from '#/utils/payloadValidationPrimitives';

import { type OwnedPayloadValidatorPool, type PayloadOf } from './contracts';
import { payloadValidationSupport } from './payloadValidationSupport';

const { isNonEmptyString, isNonEmptyStringArray, isOptional, isUniqueNonEmptyStringArray } = payloadValidationSupport;

export const devicePayloadValidators = {
    // Device lifecycle
    addDevice: (param): param is PayloadOf<'addDevice'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['trackId', 'deviceType', 'afterDeviceId']) &&
        isNonEmptyString(param.trackId) &&
        isNonEmptyString(param.deviceType) &&
        isOptional(param.afterDeviceId, isNonEmptyString),
    removeDevice: (param): param is PayloadOf<'removeDevice'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['deviceId', 'expectedTrackId', 'expectedDeviceIds']) &&
        isNonEmptyString(param.deviceId) &&
        isOptional(param.expectedTrackId, isNonEmptyString) &&
        isOptional(param.expectedDeviceIds, isNonEmptyStringArray),
    setDeviceParameter: (param): param is PayloadOf<'setDeviceParameter'> =>
        isObj(param) &&
        hasOnlyKeys(param, [
            'deviceId',
            'paramId',
            'value',
            'valueUnit',
            'expectedTrackId',
            'expectedDeviceType',
            'expectedDeviceIds',
            'expectedValue',
            'expectedValuePresent',
            'expectedTrackFrozen',
        ]) &&
        isNonEmptyString(param.deviceId) &&
        isNonEmptyString(param.paramId) &&
        isNumber(param.value) &&
        isOptional(
            param.valueUnit,
            (value): value is NonNullable<PayloadOf<'setDeviceParameter'>['valueUnit']> =>
                normalizeDeviceParameterValueUnit(value) === value
        ) &&
        isOptional(param.expectedTrackId, isNonEmptyString) &&
        isOptional(param.expectedDeviceType, isNonEmptyString) &&
        isOptional(param.expectedDeviceIds, isUniqueNonEmptyStringArray) &&
        isOptional(param.expectedValue, isNumber) &&
        isOptional(param.expectedValuePresent, (value): value is boolean => typeof value === 'boolean') &&
        isOptional(param.expectedTrackFrozen, (value): value is boolean => typeof value === 'boolean'),
    bypassDevice: (param): param is PayloadOf<'bypassDevice'> =>
        isObj(param) &&
        hasExactKeys(param, ['deviceId', 'bypassed']) &&
        isNonEmptyString(param.deviceId) &&
        typeof param.bypassed === 'boolean',
} as const satisfies OwnedPayloadValidatorPool;
