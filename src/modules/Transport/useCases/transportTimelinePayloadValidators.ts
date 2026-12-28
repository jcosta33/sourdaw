import { hasAdmissibleLevel, LEVEL_PAYLOAD_FIELDS } from '#/utils/levelPayloadFields';
import {
    hasExactKeys,
    hasNoPayload,
    hasOnlyKeys,
    isInRange,
    isNonNegativeNumber,
    isNumber,
    isObj,
    isPositiveNumber,
} from '#/utils/payloadValidationPrimitives';

import { type TransportAppAction } from '../events/transportAppActions';

type TransportActionPayload<Action extends TransportAppAction['type']> = Extract<
    TransportAppAction,
    { type: Action }
>['payload'];

function hasValidPunchInBeat(param: unknown): param is TransportActionPayload<'setPunchIn'> {
    return (
        isObj(param) &&
        hasExactKeys(param, ['beat']) &&
        isNumber(param.beat) &&
        param.beat >= 0 &&
        param.beat < Number.MAX_VALUE
    );
}

function hasValidPunchOutBeat(param: unknown): param is TransportActionPayload<'setPunchOut'> {
    return (
        isObj(param) &&
        hasExactKeys(param, ['beat']) &&
        isNumber(param.beat) &&
        param.beat > 0 &&
        param.beat <= Number.MAX_VALUE
    );
}

/**
 * Payload validators for the Transport timeline actions an AI action may name.
 * The keys are the owner's inventory; AiRuntime checks them against its strategy names.
 */
export const transportTimelinePayloadValidators = {
    setTempo: (param: unknown): param is TransportActionPayload<'setTempo'> =>
        // `tempoChangeId` is internal undo/redo routing: it pins a tempo write to one
        // tempo-map event. An AI-supplied id would let a prompt edit an arbitrary
        // tempo event without naming a position, so the exact-keys check rejects it.
        isObj(param) && hasExactKeys(param, ['bpm']) && isInRange(param.bpm, 20, 300),
    setTimeSignature: (param: unknown): param is TransportActionPayload<'setTimeSignature'> =>
        // `expectedNumerator` and `expectedDenominator` are internal undo/redo conflict guards
        // rejected through the AI action boundary.
        isObj(param) &&
        hasExactKeys(param, ['numerator', 'denominator']) &&
        isInRange(param.numerator, 1, 32) &&
        (param.denominator === 2 || param.denominator === 4 || param.denominator === 8 || param.denominator === 16),
    setPlayback: (param: unknown): param is TransportActionPayload<'setPlayback'> =>
        isObj(param) && hasExactKeys(param, ['playing']) && typeof param.playing === 'boolean',
    stopPlayback: hasNoPayload,
    seekPlayhead: (param: unknown): param is TransportActionPayload<'seekPlayhead'> =>
        isObj(param) && hasExactKeys(param, ['beat']) && isNonNegativeNumber(param.beat),
    setLoopEnabled: (param: unknown): param is TransportActionPayload<'setLoopEnabled'> =>
        isObj(param) && hasExactKeys(param, ['enabled']) && typeof param.enabled === 'boolean',
    setLoopRegion: (param: unknown): param is TransportActionPayload<'setLoopRegion'> =>
        isObj(param) &&
        hasExactKeys(param, ['startBeat', 'endBeat']) &&
        isNonNegativeNumber(param.startBeat) &&
        isPositiveNumber(param.endBeat) &&
        param.endBeat > param.startBeat,
    setPunchIn: hasValidPunchInBeat,
    setPunchOut: hasValidPunchOutBeat,
    setPunchEnabled: (param: unknown): param is TransportActionPayload<'setPunchEnabled'> =>
        isObj(param) && hasExactKeys(param, ['enabled']) && typeof param.enabled === 'boolean',
    setMetronomeEnabled: (param: unknown): param is TransportActionPayload<'setMetronomeEnabled'> =>
        isObj(param) && hasExactKeys(param, ['enabled']) && typeof param.enabled === 'boolean',
    setMetronomeVolume: (param: unknown): param is TransportActionPayload<'setMetronomeVolume'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['volume', 'volumeDb', 'deltaDb']) &&
        hasAdmissibleLevel(param, LEVEL_PAYLOAD_FIELDS.setMetronomeVolume),
} as const;
