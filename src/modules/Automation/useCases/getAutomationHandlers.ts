import { type ActionHandler, type AppAction } from '#/utils/handlerContract';

import { handleAddAutomationLane } from '../handlers/automation/handleAddAutomationLane';
import { handleAddAutomationPoint } from '../handlers/automation/handleAddAutomationPoint';
import { handleAutomateParameterRange } from '../handlers/automation/handleAutomateParameterRange';
import { handleAutomateSendRange } from '../handlers/automation/handleAutomateSendRange';
import { handleAutomateSendRanges } from '../handlers/automation/handleAutomateSendRanges';
import { handleAutomateTrackGainRange } from '../handlers/automation/handleAutomateTrackGainRange';
import { handleInsertAutomationLanePoints } from '../handlers/automation/handleInsertAutomationLanePoints';
import { handleInvertAutomation } from '../handlers/automation/handleInvertAutomation';
import { handleQuantizeAutomation } from '../handlers/automation/handleQuantizeAutomation';
import { handleRecordHostedParameterTouch } from '../handlers/automation/handleRecordHostedParameterTouch';
import { handleRemoveAutomationLane } from '../handlers/automation/handleRemoveAutomationLane';
import { handleRemoveAutomationPoint } from '../handlers/automation/handleRemoveAutomationPoint';
import { handleRemoveSendAutomationRange } from '../handlers/automation/handleRemoveSendAutomationRange';
import { handleRemoveSendAutomationRanges } from '../handlers/automation/handleRemoveSendAutomationRanges';
import { handleRemoveTrackGainAutomationRange } from '../handlers/automation/handleRemoveTrackGainAutomationRange';
import { handleRestoreAutomationLanePoints } from '../handlers/automation/handleRestoreAutomationLanePoints';
import { handleRestoreAutomationPointPresence } from '../handlers/automation/handleRestoreAutomationPointPresence';
import { handleReverseAutomation } from '../handlers/automation/handleReverseAutomation';
import { handleScaleAutomation } from '../handlers/automation/handleScaleAutomation';
import { handleSetAutomationLaneEnabled } from '../handlers/automation/handleSetAutomationLaneEnabled';
import { handleStretchAutomation } from '../handlers/automation/handleStretchAutomation';
import { handleThinAutomation } from '../handlers/automation/handleThinAutomation';
import { handleAddMapping } from '../handlers/modulation/handleAddMapping';
import { handleAddModulator } from '../handlers/modulation/handleAddModulator';
import { handleRemoveMapping } from '../handlers/modulation/handleRemoveMapping';
import { handleRemoveModulator } from '../handlers/modulation/handleRemoveModulator';
import { handleUpdateModulator } from '../handlers/modulation/handleUpdateModulator';

type AutomationAction =
    | Extract<AppAction, { type: 'recordHostedParameterTouch' }>
    | Extract<AppAction, { type: 'addAutomationLane' }>
    | Extract<AppAction, { type: 'removeAutomationLane' }>
    | Extract<AppAction, { type: 'setAutomationLaneEnabled' }>
    | Extract<AppAction, { type: 'insertAutomationLanePoints' }>
    | Extract<AppAction, { type: 'addAutomationPoint' }>
    | Extract<AppAction, { type: 'automateSendRange' }>
    | Extract<AppAction, { type: 'automateSendRanges' }>
    | Extract<AppAction, { type: 'automateTrackGainRange' }>
    | Extract<AppAction, { type: 'automateParameterRange' }>
    | Extract<AppAction, { type: 'removeSendAutomationRange' }>
    | Extract<AppAction, { type: 'removeSendAutomationRanges' }>
    | Extract<AppAction, { type: 'removeTrackGainAutomationRange' }>
    | Extract<AppAction, { type: 'removeAutomationPoint' }>
    | Extract<AppAction, { type: 'scaleAutomation' }>
    | Extract<AppAction, { type: 'stretchAutomation' }>
    | Extract<AppAction, { type: 'invertAutomation' }>
    | Extract<AppAction, { type: 'reverseAutomation' }>
    | Extract<AppAction, { type: 'thinAutomation' }>
    | Extract<AppAction, { type: 'quantizeAutomation' }>
    | Extract<AppAction, { type: 'restoreAutomationLanePoints' }>
    | Extract<AppAction, { type: 'restoreAutomationPointPresence' }>
    | Extract<AppAction, { type: 'addModulator' }>
    | Extract<AppAction, { type: 'removeModulator' }>
    | Extract<AppAction, { type: 'updateModulator' }>
    | Extract<AppAction, { type: 'addMapping' }>
    | Extract<AppAction, { type: 'removeMapping' }>;

export type AutomationHandlersMap = {
    [Action in AutomationAction as Action['type']]: ActionHandler<Action>;
};

/**
 * Merges Automation `ActionHandler` maps for Command. Does **not** call `createHandler` here.
 */
export function getAutomationHandlers(): AutomationHandlersMap {
    return {
        recordHostedParameterTouch: handleRecordHostedParameterTouch,
        addAutomationLane: handleAddAutomationLane,
        removeAutomationLane: handleRemoveAutomationLane,
        setAutomationLaneEnabled: handleSetAutomationLaneEnabled,
        insertAutomationLanePoints: handleInsertAutomationLanePoints,
        addAutomationPoint: handleAddAutomationPoint,
        automateSendRange: handleAutomateSendRange,
        automateSendRanges: handleAutomateSendRanges,
        automateTrackGainRange: handleAutomateTrackGainRange,
        automateParameterRange: handleAutomateParameterRange,
        removeSendAutomationRange: handleRemoveSendAutomationRange,
        removeSendAutomationRanges: handleRemoveSendAutomationRanges,
        removeTrackGainAutomationRange: handleRemoveTrackGainAutomationRange,
        removeAutomationPoint: handleRemoveAutomationPoint,
        scaleAutomation: handleScaleAutomation,
        stretchAutomation: handleStretchAutomation,
        invertAutomation: handleInvertAutomation,
        reverseAutomation: handleReverseAutomation,
        thinAutomation: handleThinAutomation,
        quantizeAutomation: handleQuantizeAutomation,
        restoreAutomationLanePoints: handleRestoreAutomationLanePoints,
        restoreAutomationPointPresence: handleRestoreAutomationPointPresence,
        addModulator: handleAddModulator,
        removeModulator: handleRemoveModulator,
        updateModulator: handleUpdateModulator,
        addMapping: handleAddMapping,
        removeMapping: handleRemoveMapping,
    };
}
