import {
    hasExactKeys,
    hasNoPayload,
    hasOnlyKeys,
    isInRange,
    isNonNegativeNumber,
    isNumber,
    isObj,
    isOptionalOwn,
} from '#/utils/payloadValidationPrimitives';
import { MAX_TRACK_HEIGHT, MIN_TRACK_HEIGHT } from '#/utils/trackHeightLimits';
import { MAX_TRANSPORT_BARS, MIN_TRANSPORT_BARS } from '#/utils/transportBarsLimits';

import { type OwnedPayloadValidatorPool, type PayloadOf } from './contracts';
import { payloadValidationSupport } from './payloadValidationSupport';

const { hasClipId, isNonEmptyString } = payloadValidationSupport;

export const workspacePayloadValidators = {
    // UI / workspace toggles — no payload validation needed for legacy view
    // state only actions. New payloadless AI-reachable meta actions still get
    // an explicit undefined guard so malformed model output is rejected.
    openPreferencesDialog: hasNoPayload,
    openMixer: 'unchecked',
    closeMixer: 'unchecked',
    toggleSidebar: 'unchecked',
    toggleInspector: 'unchecked',
    toggleChatPanel: 'unchecked',
    togglePlayback: 'unchecked',
    toggleRecording: 'unchecked',
    toggleCountIn: (param): param is PayloadOf<'toggleCountIn'> =>
        isObj(param) && hasExactKeys(param, ['enabled']) && typeof param.enabled === 'boolean',
    togglePreRoll: (param): param is PayloadOf<'togglePreRoll'> =>
        isObj(param) && hasExactKeys(param, ['enabled']) && typeof param.enabled === 'boolean',
    setCountInBars: (param): param is PayloadOf<'setCountInBars'> =>
        isObj(param) &&
        hasExactKeys(param, ['bars']) &&
        isInRange(param.bars, MIN_TRANSPORT_BARS, MAX_TRANSPORT_BARS) &&
        Number.isInteger(param.bars),
    setPreRollBars: (param): param is PayloadOf<'setPreRollBars'> =>
        isObj(param) &&
        hasExactKeys(param, ['bars']) &&
        isInRange(param.bars, MIN_TRANSPORT_BARS, MAX_TRANSPORT_BARS) &&
        Number.isInteger(param.bars),
    setEditingTool: 'unchecked',
    setMarqueeSelection: 'unchecked',
    setWorkspaceMode: 'unchecked',
    setSnapValue: 'unchecked',
    zoomToFit: 'unchecked',
    zoomToSelection: 'unchecked',
    // The writer clamps a height, so an out-of-range one is refused here rather than silently moved.
    setTrackHeight: (param): param is PayloadOf<'setTrackHeight'> =>
        isObj(param) &&
        hasExactKeys(param, ['trackId', 'height']) &&
        isNonEmptyString(param.trackId) &&
        isInRange(param.height, MIN_TRACK_HEIGHT, MAX_TRACK_HEIGHT),

    // Scratch pad
    toggleScratchPad: 'unchecked',

    // Control surface
    connectPush: 'unchecked',
    disconnectPush: 'unchecked',
    setControlSurface: 'unchecked',

    // Groove
    // A provider names the clip and the grid; the template and its source revision are application-materialized.
    extractGroove: (param): param is PayloadOf<'extractGroove'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['clipId', 'subdivision']) &&
        isNonEmptyString(param.clipId) &&
        isOptionalOwn(param, 'subdivision', (value): value is string =>
            ['1/8', '1/16', '1/32', '1/16T'].includes(String(value))
        ),
    // A provider names the clip, a template from the groove pool and the strength; the pool is checked by the owner.
    applyGroove: (param): param is PayloadOf<'applyGroove'> =>
        isObj(param) &&
        hasOnlyKeys(param, ['clipId', 'grooveId', 'amount']) &&
        isNonEmptyString(param.clipId) &&
        isNonEmptyString(param.grooveId) &&
        isOptionalOwn(param, 'amount', (value): value is number => isInRange(value, 0, 1)),

    // Pattern instance
    createPatternInstance: (param): param is PayloadOf<'createPatternInstance'> =>
        isObj(param) &&
        hasExactKeys(param, ['sourceClipId', 'targetTrackId', 'startBeat']) &&
        isNonEmptyString(param.sourceClipId) &&
        isNonEmptyString(param.targetTrackId) &&
        isNonNegativeNumber(param.startBeat),
    detachPatternInstance: hasClipId,

    // Warp
    // A provider names the edit; the plan is application-materialized and never accepted from it.
    quantizeTransients: (param): param is PayloadOf<'quantizeTransients'> =>
        isObj(param) &&
        hasOnlyKeys(param, [
            'clipId',
            'gridSize',
            'strength',
            'swing',
            'sensitivity',
            'minConfidence',
            'startBeat',
            'endBeat',
        ]) &&
        isNonEmptyString(param.clipId) &&
        isInRange(param.gridSize, 1 / 32, 4) &&
        ['strength', 'swing', 'sensitivity', 'minConfidence'].every((key) =>
            isOptionalOwn(param, key, (value): value is number => isInRange(value, 0, 1))
        ) &&
        isOptionalOwn(param, 'startBeat', isNumber) &&
        isOptionalOwn(param, 'endBeat', isNumber) &&
        (!isNumber(param.startBeat) || !isNumber(param.endBeat) || param.endBeat > param.startBeat),
} as const satisfies OwnedPayloadValidatorPool;
