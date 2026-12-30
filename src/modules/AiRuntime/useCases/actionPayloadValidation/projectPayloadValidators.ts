import {
    hasExactKeys,
    hasNoPayload,
    isNonNegativeNumber,
    isObj,
} from '#/utils/payloadValidationPrimitives';

import { type OwnedPayloadValidatorPool, type PayloadOf } from './contracts';
import { payloadValidationSupport } from './payloadValidationSupport';

const { isString, isOptional } = payloadValidationSupport;

export const projectPayloadValidators = {
    // Only the application composes a brief write (`brief.compile`), and the Project handler reads
    // the whole brief again before writing, so this checks the envelope it arrives in.
    setProductionBrief: (param): param is PayloadOf<'setProductionBrief'> =>
        isObj(param) &&
        hasExactKeys(param, ['expectedRevision', 'brief']) &&
        Number.isInteger(param.expectedRevision) &&
        isNonNegativeNumber(param.expectedRevision) &&
        isObj(param.brief),

    // Imports / exports / project lifecycle
    exportProject: (param): param is PayloadOf<'exportProject'> => isObj(param) && isOptional(param.format, isString),
    exportMidi: (param): param is PayloadOf<'exportMidi'> => isObj(param) && isString(param.clipId),
    exportDawProject: 'unchecked',
    saveProject: 'unchecked',
    newProject: 'unchecked',

    // Collaboration lifecycle
    createCollabSession: 'unchecked',
    joinCollabSession: (param): param is PayloadOf<'joinCollabSession'> =>
        isObj(param) && isString(param.inviteString) && isString(param.peerName),
    leaveCollabSession: 'unchecked',

    // Preset / template
    savePreset: 'unchecked',
    saveTrackTemplate: 'unchecked',
    deleteTrackTemplate: 'unchecked',

    // Analysis
    analyzeMix: 'unchecked',
    getLatencyReport: 'unchecked',
    enableMpe: 'unchecked',
    disableMpe: 'unchecked',
    scanPlugins: 'unchecked',
    detectTempo: 'unchecked',
    detectKey: 'unchecked',

    // Macros + undo tree
    startMacroRecording: 'unchecked',
    stopMacroRecording: 'unchecked',
    playMacro: 'unchecked',
    deleteMacro: 'unchecked',
    undo: hasNoPayload,
    redo: hasNoPayload,
    toggleUndoTree: 'unchecked',
    labelUndoBranch: 'unchecked',

    // Track alternatives

    // Setlist / session
    nextSetlistItem: 'unchecked',
    previousSetlistItem: 'unchecked',
    triggerScene: 'unchecked',

    // Control room
    switchMonitor: 'unchecked',
    toggleControlRoomDim: 'unchecked',
    toggleControlRoomMono: 'unchecked',

    // Transport misc
    toggleLoopRecord: 'unchecked',
    togglePunchRecording: 'unchecked',

    // Node view
    toggleNodeView: 'unchecked',
} as const satisfies OwnedPayloadValidatorPool;
