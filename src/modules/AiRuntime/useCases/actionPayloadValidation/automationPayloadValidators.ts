import { TRACK_FADER_LAW } from '#/utils/audioLevelLaw';
import { isLevelDelta, statesLevelOnce } from '#/utils/levelPayloadFields';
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

import { type OwnedPayloadValidatorPool, type PayloadOf } from './contracts';
import { payloadValidationSupport } from './payloadValidationSupport';

const { isNonEmptyString, isOptional, isUniqueNonEmptyStringArray } = payloadValidationSupport;

function isBarNumber(value: unknown): value is number {
    return isNumber(value) && Number.isInteger(value) && value >= 1;
}

/**
 * A range stated in exactly one form: a section reference, a section with the bars
 * before it, a bar range with both ends, or a beat range with both ends. Whether it ends after it starts is the
 * resolver's to say, with the reason, rather than a bare shape refusal here.
 */
function isMusicalRangeReference(value: unknown): boolean {
    if (!isObj(value)) {
        return false;
    }
    if (hasExactKeys(value, ['section'])) {
        return isNonEmptyString(value.section);
    }
    if (hasExactKeys(value, ['section', 'barsBefore'])) {
        return isNonEmptyString(value.section) && isBarNumber(value.barsBefore);
    }
    if (hasExactKeys(value, ['startBar', 'endBar'])) {
        return isBarNumber(value.startBar) && isBarNumber(value.endBar);
    }
    return (
        hasExactKeys(value, ['startBeat', 'endBeat']) && isNonNegativeNumber(value.startBeat) && isNumber(value.endBeat)
    );
}

function isAutomationCurve(
    value: unknown
): value is 'linear' | 'step' | 'exponential' | 's-curve' | 'stairs' | 'smooth' | 'bezier' {
    return (
        value === 'linear' ||
        value === 'step' ||
        value === 'exponential' ||
        value === 's-curve' ||
        value === 'stairs' ||
        value === 'smooth' ||
        value === 'bezier'
    );
}

function isAutomationControlPoint(value: unknown): value is { x: number; y: number } {
    return isObj(value) && hasExactKeys(value, ['x', 'y']) && isInRange(value.x, 0, 1) && isInRange(value.y, 0, 1);
}

function hasValidAutomationPointKeys(param: Record<string, unknown>): boolean {
    return hasOnlyKeys(param, [
        'laneId',
        'beat',
        'value',
        'valueDb',
        'deltaDb',
        'curve',
        'tension',
        'stairSteps',
        'cp1',
        'cp2',
    ]);
}

function hasAutomationPointIdentity(param: Record<string, unknown>): boolean {
    return (
        Object.hasOwn(param, 'laneId') &&
        Object.hasOwn(param, 'beat') &&
        isNonEmptyString(param.laneId) &&
        isNonNegativeNumber(param.beat)
    );
}

function hasAutomationPointLevel(param: Record<string, unknown>): boolean {
    return (
        statesLevelOnce(param, 'value', 'valueDb') &&
        isOptionalOwn(param, 'value', isNumber) &&
        isOptionalOwn(param, 'valueDb', (value): value is number =>
            isInRange(value, TRACK_FADER_LAW.floorDb, TRACK_FADER_LAW.ceilingDb)
        ) &&
        isOptionalOwn(param, 'deltaDb', isLevelDelta)
    );
}

function hasAutomationPointCurve(param: Record<string, unknown>): boolean {
    return (
        isOptional(param.curve, isAutomationCurve) &&
        isOptional(param.tension, (value): value is number => isInRange(value, -1, 1)) &&
        isOptional(param.stairSteps, (value): value is number => isInRange(value, 2, 32) && Number.isInteger(value)) &&
        isOptional(param.cp1, isAutomationControlPoint) &&
        isOptional(param.cp2, isAutomationControlPoint)
    );
}

export const automationPayloadValidators = {
    // Automation
    addAutomationLane: (param): param is PayloadOf<'addAutomationLane'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'parameterId', 'parameterName']) &&
        isNonEmptyString(param.trackId) &&
        isNonEmptyString(param.parameterId) &&
        isNonEmptyString(param.parameterName),
    automateSendRange: (param): param is PayloadOf<'automateSendRange'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackIds', 'busId', 'sectionName', 'reductionDb']) &&
        Array.isArray(param.trackIds) &&
        param.trackIds.length > 0 &&
        param.trackIds.every(isNonEmptyString) &&
        new Set(param.trackIds).size === param.trackIds.length &&
        isNonEmptyString(param.busId) &&
        isNonEmptyString(param.sectionName) &&
        isInRange(param.reductionDb, Number.MIN_VALUE, 60),
    automateSendRanges: (param): param is PayloadOf<'automateSendRanges'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackIds', 'busId', 'sectionIds', 'tailBars', 'targetLevelDb']) &&
        isUniqueNonEmptyStringArray(param.trackIds) &&
        isNonEmptyString(param.busId) &&
        isUniqueNonEmptyStringArray(param.sectionIds) &&
        isInRange(param.tailBars, 1, 16) &&
        Number.isInteger(param.tailBars) &&
        isInRange(param.targetLevelDb, -60, 0),
    automateTrackGainRange: (param): param is PayloadOf<'automateTrackGainRange'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackIds', 'sectionName', 'gainDb']) &&
        Array.isArray(param.trackIds) &&
        param.trackIds.length > 0 &&
        param.trackIds.every(isNonEmptyString) &&
        new Set(param.trackIds).size === param.trackIds.length &&
        isNonEmptyString(param.sectionName) &&
        isInRange(param.gainDb, Number.MIN_VALUE, 6),
    // Shape only: whether the section exists, the bars fit the meter, and the
    // target fits the lane's law is the owning handler's to judge against the
    // live project, and the state guards resolve the range against the plan's.
    automateParameterRange: (param): param is PayloadOf<'automateParameterRange'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['trackId', 'parameterId', 'range', 'valueDb', 'deltaDb', 'value', 'rampIn', 'rampOut']) &&
        isNonEmptyString(param.trackId) &&
        isNonEmptyString(param.parameterId) &&
        isMusicalRangeReference(param.range) &&
        statesLevelOnce(param, 'value', 'valueDb') &&
        isOptionalOwn(param, 'value', isNumber) &&
        isOptionalOwn(param, 'valueDb', (value): value is number =>
            isInRange(value, TRACK_FADER_LAW.floorDb, TRACK_FADER_LAW.ceilingDb)
        ) &&
        isOptionalOwn(param, 'deltaDb', isLevelDelta) &&
        isOptionalOwn(param, 'rampIn', isNonNegativeNumber) &&
        isOptionalOwn(param, 'rampOut', isNonNegativeNumber),
    renderProjectSections: (param): param is PayloadOf<'renderProjectSections'> =>
        isObj(param) &&
        hasExactKeys(param, ['sectionIds']) &&
        isUniqueNonEmptyStringArray(param.sectionIds) &&
        param.sectionIds.length <= 16,
    // The decibel forms carry no lane here — a payload validator sees only the
    // payload — so the range they are judged against is the fader law's, and
    // `validateActions` is where the lane itself must turn out to hold gain
    // amplitudes at all.
    addAutomationPoint: (param): param is PayloadOf<'addAutomationPoint'> =>
        isObj(param) &&
        hasValidAutomationPointKeys(param) &&
        hasAutomationPointIdentity(param) &&
        hasAutomationPointLevel(param) &&
        hasAutomationPointCurve(param),
    setAutomationLaneEnabled: (param): param is PayloadOf<'setAutomationLaneEnabled'> =>
        isObj(param) &&
        hasExactKeys(param, ['laneId', 'enabled']) &&
        isNonEmptyString(param.laneId) &&
        typeof param.enabled === 'boolean',

    // Automation secondary ops
    setAutomationMode: (param): param is PayloadOf<'setAutomationMode'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'mode']) &&
        isNonEmptyString(param.trackId) &&
        (param.mode === 'read' ||
            param.mode === 'write' ||
            param.mode === 'touch' ||
            param.mode === 'latch' ||
            param.mode === 'off'),
    scaleAutomation: (param): param is PayloadOf<'scaleAutomation'> =>
        isObj(param) &&
        hasExactKeys(param, ['laneId', 'factor']) &&
        isNonEmptyString(param.laneId) &&
        isInRange(param.factor, Number.MIN_VALUE, 16),
    stretchAutomation: (param): param is PayloadOf<'stretchAutomation'> =>
        isObj(param) &&
        hasExactKeys(param, ['laneId', 'factor']) &&
        isNonEmptyString(param.laneId) &&
        isInRange(param.factor, Number.MIN_VALUE, 16),
    invertAutomation: (param): param is PayloadOf<'invertAutomation'> =>
        isObj(param) && hasExactKeys(param, ['laneId']) && isNonEmptyString(param.laneId),
    reverseAutomation: (param): param is PayloadOf<'reverseAutomation'> =>
        isObj(param) && hasExactKeys(param, ['laneId']) && isNonEmptyString(param.laneId),
    thinAutomation: (param): param is PayloadOf<'thinAutomation'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['laneId', 'tolerance']) &&
        Object.hasOwn(param, 'laneId') &&
        isNonEmptyString(param.laneId) &&
        isOptional(param.tolerance, isPositiveNumber),
    quantizeAutomation: (param): param is PayloadOf<'quantizeAutomation'> =>
        isObj(param) &&
        hasExactKeys(param, ['laneId', 'gridSize']) &&
        isNonEmptyString(param.laneId) &&
        isInRange(param.gridSize, Number.MIN_VALUE, 64),
} as const satisfies OwnedPayloadValidatorPool;
