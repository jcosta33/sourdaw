import { handleAddTimeSignatureChange } from '../handlers/transport/handleAddTimeSignatureChange';
import { createEditTempoMapHandler, handleEditTempoMap } from '../handlers/transport/handleEditTempoMap';
import { handleNavigateSection } from '../handlers/transport/handleNavigateSection';
import { handleRehearseSection } from '../handlers/transport/handleRehearseSection';
import { handleRemoveTimeSignatureChange } from '../handlers/transport/handleRemoveTimeSignatureChange';
import { handleRestoreLoopRegion } from '../handlers/transport/handleRestoreLoopRegion';
import { handleRestoreMasterGain } from '../handlers/transport/handleRestoreMasterGain';
import { handleRestorePunchRegion } from '../handlers/transport/handleRestorePunchRegion';
import { createRestoreTempoEditHandler, handleRestoreTempoEdit } from '../handlers/transport/handleRestoreTempoEdit';
import {
    createRestoreTempoMapEditHandler,
    handleRestoreTempoMapEdit,
} from '../handlers/transport/handleRestoreTempoMapEdit';
import { handleRestoreTimeSignatureChanges } from '../handlers/transport/handleRestoreTimeSignatureChanges';
import { handleSeekPlayhead } from '../handlers/transport/handleSeekPlayhead';
import { handleSetCountInBars } from '../handlers/transport/handleSetCountInBars';
import { handleSetLoopEnabled } from '../handlers/transport/handleSetLoopEnabled';
import { handleSetLoopRegion } from '../handlers/transport/handleSetLoopRegion';
import { handleSetMasterGain } from '../handlers/transport/handleSetMasterGain';
import { handleSetMetronomeEnabled } from '../handlers/transport/handleSetMetronomeEnabled';
import { handleSetMetronomeVolume } from '../handlers/transport/handleSetMetronomeVolume';
import { handleSetPlayback } from '../handlers/transport/handleSetPlayback';
import { handleSetPreRollBars } from '../handlers/transport/handleSetPreRollBars';
import { handleSetPunchEnabled } from '../handlers/transport/handleSetPunchEnabled';
import { handleSetPunchIn } from '../handlers/transport/handleSetPunchIn';
import { handleSetPunchOut } from '../handlers/transport/handleSetPunchOut';
import { createSetTempoHandler, handleSetTempo } from '../handlers/transport/handleSetTempo';
import { handleSetTimeSignature } from '../handlers/transport/handleSetTimeSignature';
import { handleStopPlayback } from '../handlers/transport/handleStopPlayback';
import { handleToggleCountIn } from '../handlers/transport/handleToggleCountIn';
import { handleToggleLoop } from '../handlers/transport/handleToggleLoop';
import { handleToggleMetronome } from '../handlers/transport/handleToggleMetronome';
import { handleTogglePlayback } from '../handlers/transport/handleTogglePlayback';
import { handleTogglePreRoll } from '../handlers/transport/handleTogglePreRoll';
import { handleTogglePunch } from '../handlers/transport/handleTogglePunch';
import { handleToggleRecording } from '../handlers/transport/handleToggleRecording';

export type TransportHandlersMap = {
    addTimeSignatureChange: typeof handleAddTimeSignatureChange;
    removeTimeSignatureChange: typeof handleRemoveTimeSignatureChange;
    restorePunchRegion: typeof handleRestorePunchRegion;
    restoreLoopRegion: typeof handleRestoreLoopRegion;
    restoreTimeSignatureChanges: typeof handleRestoreTimeSignatureChanges;
    restoreMasterGain: typeof handleRestoreMasterGain;
    navigateSection: typeof handleNavigateSection;
    rehearseSection: typeof handleRehearseSection;
    seekPlayhead: typeof handleSeekPlayhead;
    setCountInBars: typeof handleSetCountInBars;
    setLoopEnabled: typeof handleSetLoopEnabled;
    setLoopRegion: typeof handleSetLoopRegion;
    setMasterGain: typeof handleSetMasterGain;
    setMetronomeVolume: typeof handleSetMetronomeVolume;
    setPlayback: typeof handleSetPlayback;
    setMetronomeEnabled: typeof handleSetMetronomeEnabled;
    setPreRollBars: typeof handleSetPreRollBars;
    setPunchIn: typeof handleSetPunchIn;
    setPunchEnabled: typeof handleSetPunchEnabled;
    setPunchOut: typeof handleSetPunchOut;
    setTempo: typeof handleSetTempo;
    restoreTempoEdit: typeof handleRestoreTempoEdit;
    editTempoMap: typeof handleEditTempoMap;
    restoreTempoMapEdit: typeof handleRestoreTempoMapEdit;
    setTimeSignature: typeof handleSetTimeSignature;
    stopPlayback: typeof handleStopPlayback;
    toggleCountIn: typeof handleToggleCountIn;
    toggleLoop: typeof handleToggleLoop;
    toggleMetronome: typeof handleToggleMetronome;
    togglePlayback: typeof handleTogglePlayback;
    togglePreRoll: typeof handleTogglePreRoll;
    togglePunch: typeof handleTogglePunch;
    toggleRecording: typeof handleToggleRecording;
};

/**
 * Merges Transport `ActionHandler` maps for Command. Does **not** call `createHandler` here.
 */
export function getTransportHandlers(isCaptureActive?: () => boolean): TransportHandlersMap {
    let restoreTempoMapEdit = handleRestoreTempoMapEdit;
    if (isCaptureActive) {
        restoreTempoMapEdit = createRestoreTempoMapEditHandler(isCaptureActive);
    }
    return {
        setTempo: isCaptureActive ? createSetTempoHandler(isCaptureActive) : handleSetTempo,
        restoreTempoEdit: isCaptureActive ? createRestoreTempoEditHandler(isCaptureActive) : handleRestoreTempoEdit,
        editTempoMap: isCaptureActive ? createEditTempoMapHandler(isCaptureActive) : handleEditTempoMap,
        restoreTempoMapEdit,
        togglePlayback: handleTogglePlayback,
        stopPlayback: handleStopPlayback,
        toggleRecording: handleToggleRecording,
        toggleLoop: handleToggleLoop,
        toggleMetronome: handleToggleMetronome,
        setLoopEnabled: handleSetLoopEnabled,
        setMetronomeEnabled: handleSetMetronomeEnabled,
        restoreLoopRegion: handleRestoreLoopRegion,
        restoreTimeSignatureChanges: handleRestoreTimeSignatureChanges,
        restoreMasterGain: handleRestoreMasterGain,
        setMasterGain: handleSetMasterGain,
        setMetronomeVolume: handleSetMetronomeVolume,
        setPlayback: handleSetPlayback,
        setLoopRegion: handleSetLoopRegion,
        navigateSection: handleNavigateSection,
        rehearseSection: handleRehearseSection,
        seekPlayhead: handleSeekPlayhead,
        setPunchIn: handleSetPunchIn,
        setPunchEnabled: handleSetPunchEnabled,
        setPunchOut: handleSetPunchOut,
        togglePunch: handleTogglePunch,
        toggleCountIn: handleToggleCountIn,
        setCountInBars: handleSetCountInBars,
        setTimeSignature: handleSetTimeSignature,
        addTimeSignatureChange: handleAddTimeSignatureChange,
        removeTimeSignatureChange: handleRemoveTimeSignatureChange,
        restorePunchRegion: handleRestorePunchRegion,
        togglePreRoll: handleTogglePreRoll,
        setPreRollBars: handleSetPreRollBars,
    };
}
