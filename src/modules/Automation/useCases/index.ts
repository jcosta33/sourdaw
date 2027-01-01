// Automation/useCases — public contract surface for cross-module automation access.
export { addAutomationLane } from './automation/addAutomationLane';
export { getSendAutomationBusId } from './automation/getSendAutomationBusId';
export { addAutomationPoint } from './automation/addAutomationPoint';
export { batchAddAutomationPoints } from './automation/batchAddAutomationPoints';
export { createAutomationLane } from './automation/createAutomationLane';
export { setAutomationParameterRangeResolver } from './automation/automationParameterRangeDependencies';
export { clipAutomationMoveStateMatches } from './automation/clipAutomationMoveStateMatches';
export { cloneClipAutomationLanes } from './automation/cloneClipAutomationLanes';
export { cloneTrackAutomationLanes } from './automation/cloneTrackAutomationLanes';
export { duplicateClipAutomation } from './automation/duplicateClipAutomation';
export { duplicateClipAutomationBatch } from './automation/duplicateClipAutomationBatch';
export { getClipAutomationMoveState } from './automation/getClipAutomationMoveState';
export { deleteAutomationTimeRange } from './automation/deleteAutomationTimeRange';
export { recordAutomationValue } from './automationRecording/recordAutomationValue';
export { captureAutomationRecordingRollback } from './automationRecording/captureAutomationRecordingRollback';
export { capturePendingGainRecordingFlush } from './automationRecording/capturePendingGainRecordingFlush';
export { flushPendingGainRecordingHistory } from './automationRecording/flushPendingGainRecordingHistory';
export { hasPendingGainRecordingHistory } from './automationRecording/hasPendingGainRecordingHistory';
export { setAutomationRecordingDependencies } from './automationRecording/recordingDependencies';
export { setModulationDependencies } from './modulation/modulationDependencies';
export { buildOfflineModulatorPlans } from './modulation/offlineModulatorSchedule';
export { computeModulatorValue } from './modulation/computeModulatorValue';
export { removeAutomationLane } from './automation/removeAutomationLane';
export { removeAutomationLanesForTrack } from './automation/removeAutomationLanesForTrack';
export { removeAutomationPoint } from './automation/removeAutomationPoint';
export { removeAutomationPointAtBeat } from './automation/removeAutomationPointAtBeat';
export { removeAutomationPointById } from './automation/removeAutomationPointById';
export { prepareAutomationTimeOperation } from './automation/prepareAutomationTimeOperation';
export { isValidAutomationTimeStateRestorePlan } from './automation/isValidAutomationTimeStateRestorePlan';
export { prepareAutomationTimeStateRestore } from './automation/prepareAutomationTimeStateRestore';
export { prepareClipAutomationShiftTransaction } from './automation/prepareClipAutomationShiftTransaction';
export { replaceAutomationLanePoints } from './automation/replaceAutomationLanePoints';
export { restoreAutomationLanes } from './automation/restoreAutomationLanes';
export { restoreAutomationLanesAtPositions } from './automation/restoreAutomationLanesAtPositions';
export { isExactAutomationLaneSnapshots } from './automation/isExactAutomationLaneSnapshots';
export { isExactClipAutomationMoveSnapshots } from './automation/isExactClipAutomationMoveSnapshots';
export { restoreClipAutomationMoveState } from './automation/restoreClipAutomationMoveState';
export { restoreAutomationSnapshot } from './restoreAutomationSnapshot';
export { shiftAutomationAfterBeat } from './automation/shiftAutomationAfterBeat';
export { shiftClipAutomation } from './automation/shiftClipAutomation';
export { updateAutomationPoint } from './automation/updateAutomationPoint';
export { setAutomationPointCurve } from './automation/setAutomationPointCurve';
export { setAutomationPointTension } from './automation/setAutomationPointTension';
export { startAutomationPointDrag } from './automation/startAutomationPointDrag';
export { simplifyGesturePoints } from './automation/simplifyGesturePoints';
export { toggleAutomationVisibility } from './automation/toggleAutomationVisibility';
export { toggleLaneCollapsed } from './automation/toggleLaneCollapsed';

export { startAutomationRecording } from './automationRecording/startAutomationRecording';
export { stopAutomationRecording } from './automationRecording/stopAutomationRecording';
export { captureTouchAutomationRecordingAuthority } from './automationRecording/captureTouchAutomationRecordingAuthority';
export { releaseTouchAutomation } from './automationRecording/releaseTouchAutomation';
export { releaseTouchAutomationForTrack } from './automationRecording/releaseTouchAutomationForTrack';
export { resolveAutoMatchValue } from './automationRecording/resolveAutoMatchValue';
export { isWritingAutomation } from './automationRecording/isWritingAutomation';

export { beginDrawSession } from './beginDrawSession';
export { paintDrawPoint } from './paintDrawPoint';
export { endDrawSession } from './endDrawSession';
export { cancelDrawSession } from './cancelDrawSession';
export { selectPointsInRange } from './automationSelection/selectPointsInRange';

export { applyModulation } from './modulation/applyModulation';
export { applyModulationToEngine } from './modulation/applyModulationToEngine';
export { readAppliedModulationValue } from './modulation/readAppliedModulationValue';
export { clearAppliedModulationValues } from './modulation/clearAppliedModulationValues';
export { addModulator } from './modulation/addModulator';
export { removeModulator } from './modulation/removeModulator';
export { updateModulator } from './modulation/updateModulator';
export { addMapping } from './modulation/addMapping';
export { hydrateModulationState } from './modulation/hydrateModulationState';
export { removeMapping } from './modulation/removeMapping';
export { restoreTrackModulationReferences } from './modulation/restoreTrackModulationReferences';
export { updateMapping } from './modulation/updateMapping';

export { getAutomationLanes } from './getAutomationLanes';
export { getAutomationStoreState } from './getAutomationStoreState';
export { getAutomationHandlers } from './getAutomationHandlers';
export { findFollowerLaneRefusal } from './automation/findFollowerLaneRefusal';

export { deleteSelectedPoints } from './automationSelection/deleteSelectedPoints';
export { getSelectionBounds } from './automationSelection/getSelectionBounds';
export { adjustYZoom } from './automationZoom/adjustYZoom';
export { zoomToUsedRange } from './automationZoom/zoomToUsedRange';

// Helper for playheadScheduler
export { getAutomationValueAtBeat } from './automation/getAutomationValueAtBeat';
export { insertAutomationLanePoints } from './automation/insertAutomationLanePoints';
export { getAutomationLaneCeiling } from './automation/getAutomationLaneCeiling';
export { getScaledGainAutomationPreview } from './automation/getScaledGainAutomationPreview';
export { isLinearGainAutomationLane } from './automation/isLinearGainAutomationLane';
export { isRecordingAutomation } from './automationRecording/isRecordingAutomation';
export { isRecordingIntoPlayingLane } from './automationRecording/isRecordingIntoPlayingLane';

export { createOfflineAutomationEvaluator } from './automation/createOfflineAutomationEvaluator';

export { readActiveModulationValue } from './modulation/readActiveModulationValue';
export { isGlutenLeafModulated } from './modulation/isGlutenLeafModulated';
export { requestModulationRedelivery } from './modulation/requestModulationRedelivery';
export { cancelModulationRedelivery } from './modulation/cancelModulationRedelivery';

export { createHostedTouchAutomationRecording } from './automationRecording/createHostedTouchAutomationRecording';
export { findEnabledTrackAutomationLane } from './automationRecording/findEnabledTrackAutomationLane';
