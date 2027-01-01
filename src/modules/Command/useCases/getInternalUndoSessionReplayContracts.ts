import {
    type InternalReplayActionType,
    internalReplayOwnerValidationByActionType,
} from '../models/InternalReplayOwnerValidation';
import { getHandlerByType } from '../stores/handlerRegistry';

import { validateTransportBarsSessionEntry } from './validateTransportBarsSessionEntry';
import { validateTransportToggleSessionEntry } from './validateTransportToggleSessionEntry';
import { validateVersionedCommandArguments } from './versionedCommandArgumentKeys';

import type { SessionActionContract } from '../stores/undoSessionMirror';

function createInternalReplayContract(actionType: InternalReplayActionType): SessionActionContract {
    const ownerValidation = internalReplayOwnerValidationByActionType[actionType];
    return {
        actionType,
        operationVersion: 1,
        role: 'internal-replay',
        validateArguments: (payload: unknown) => {
            const ownerValidator = getHandlerByType(actionType)?.validateSessionActionArguments;
            // These internal actions carry owner-defined captures wider than
            // their neutral Command snapshots. Their owner validators decode
            // the complete shapes without widening executable discovery.
            if (ownerValidation === 'owner-only') {
                return ownerValidator?.(payload) === true;
            }
            if (!validateVersionedCommandArguments(actionType, payload)) {
                return false;
            }
            if (ownerValidation === 'optional') {
                return ownerValidator?.(payload) ?? true;
            }
            return ownerValidator?.(payload) === true;
        },
    };
}

/**
 * A recorded automation pass begins its entry with this inverse; the owner keeps only the
 * pass whose undo restores exactly what it replaced.
 */
function createEntryBeginningReplayContract(
    actionType: 'restoreAutomationLanePoints' | 'restoreSectionBeats'
): SessionActionContract {
    return {
        ...createInternalReplayContract(actionType),
        validateEntry: (entry) => getHandlerByType(actionType)?.validateSessionEntry?.(entry) === true,
    };
}

function createCapturedDeviceReplayContract(
    actionType:
        | 'setBacteriaFactoryPatch'
        | 'setCrustFactoryPreset'
        | 'setGlutenFactoryPreset'
        | 'setGrandBouleDeviceState'
        | 'setGrinderFactoryPreset'
        | 'setLevainIdentity'
        | 'setProofPatchSelection'
        | 'setToasterFactoryKit'
        | 'setToasterMasterGain'
): SessionActionContract {
    return {
        actionType,
        operationVersion: 1,
        role: 'forward',
        validateArguments: (payload: unknown) =>
            validateVersionedCommandArguments(actionType, payload) &&
            getHandlerByType(actionType)?.validateSessionActionArguments?.(payload) === true,
        validateEntry: (entry) => getHandlerByType(actionType)?.validateSessionEntry?.(entry) === true,
        restoreEntry: (entry) => getHandlerByType(actionType)?.restoreSessionEntry?.(entry),
    };
}

/** A forward command whose own handler validates the whole undo entry it recorded. */
function createOwnerEntryReplayContract(
    actionType:
        | 'addGainEnvelopePoint'
        | 'addMidiFx'
        | 'appendOverdubControllers'
        | 'bypassMidiFx'
        | 'clearChordTrack'
        | 'commitRecording'
        | 'createPatternInstance'
        | 'detachPatternInstance'
        | 'editTempoMap'
        | 'humanizeNotes'
        | 'insertTime'
        | 'moveChordEvent'
        | 'moveMarker'
        | 'moveSection'
        | 'removeChordEvent'
        | 'removeGainEnvelopePoint'
        | 'removeMidiFx'
        | 'reorderSection'
        | 'resetClipGainEnvelope'
        | 'resizeSection'
        | 'reverseClip'
        | 'scaleVelocities'
        | 'setClipGainEnvelope'
        | 'toggleChordTrack'
        | 'toggleClipGainEnvelope'
        | 'unfreezeTrack'
        | 'updateChordEvent'
        | 'updateMidiFxParam'
        | 'zoomTracksVertical'
        | 'toggleLoop'
        | 'toggleSoloSafe'
): SessionActionContract {
    return {
        actionType,
        operationVersion: 1,
        role: 'forward',
        validateArguments: (payload: unknown) => validateVersionedCommandArguments(actionType, payload),
        validateEntry: (entry) => getHandlerByType(actionType)?.validateSessionEntry?.(entry) === true,
    };
}

function createReversibleReplayContract(
    actionType:
        | 'relinkClipAudioSources'
        | 'setClapAuxReturn'
        | 'setClipDenoiseAudio'
        | 'setClipFollowAction'
        | 'setProjectPanLaw'
        | 'setProjectTuning'
): SessionActionContract {
    return {
        actionType,
        operationVersion: 1,
        role: 'forward',
        validateArguments: (payload: unknown) => validateVersionedCommandArguments(actionType, payload),
        validateEntry: (entry) =>
            [entry.action, entry.inverseAction, entry.redoAction].every(
                (action) => action?.type === actionType && validateVersionedCommandArguments(actionType, action.payload)
            ) && getHandlerByType(actionType)?.validateSessionEntry?.(entry) === true,
    };
}

function createTransportBarsReplayContract(actionType: 'setCountInBars' | 'setPreRollBars'): SessionActionContract {
    return {
        actionType,
        operationVersion: 1,
        role: 'forward',
        validateArguments: (payload: unknown) => validateVersionedCommandArguments(actionType, payload),
        validateEntry: (entry) => validateTransportBarsSessionEntry(actionType, entry),
    };
}

function createTransportBarsReplayContracts(): readonly SessionActionContract[] {
    return [createTransportBarsReplayContract('setCountInBars'), createTransportBarsReplayContract('setPreRollBars')];
}

function createTransportToggleReplayContract(actionType: 'toggleCountIn' | 'togglePreRoll'): SessionActionContract {
    return {
        actionType,
        operationVersion: 1,
        role: 'forward',
        validateArguments: (payload: unknown) => validateVersionedCommandArguments(actionType, payload),
        validateEntry: (entry) => validateTransportToggleSessionEntry(actionType, entry),
    };
}

function createTransportToggleReplayContracts(): readonly SessionActionContract[] {
    return [createTransportToggleReplayContract('toggleCountIn'), createTransportToggleReplayContract('togglePreRoll')];
}

/**
 * Not an agent command, but a person's vertical zoom is undoable and its undo survives a reload. The
 * inverse restores the heights the zoom clamped from, and the zoom's own entry validator binds it.
 */
function createVerticalZoomReplayContracts(): readonly SessionActionContract[] {
    return [createOwnerEntryReplayContract('zoomTracksVertical'), createInternalReplayContract('restoreTrackHeights')];
}

function createMidiFxReplayContracts(): readonly SessionActionContract[] {
    return [
        createOwnerEntryReplayContract('addMidiFx'),
        createOwnerEntryReplayContract('removeMidiFx'),
        createOwnerEntryReplayContract('bypassMidiFx'),
        createOwnerEntryReplayContract('updateMidiFxParam'),
    ];
}

function createLoopAndSoloSafeReplayContracts(): readonly SessionActionContract[] {
    return [
        createOwnerEntryReplayContract('toggleLoop'),
        createOwnerEntryReplayContract('toggleSoloSafe'),
        createInternalReplayContract('restoreLoopRegion'),
        createInternalReplayContract('restoreSoloSafe'),
    ];
}

/**
 * Not executable commands: the clip gain-envelope editor writes local actions whose guarded
 * entries must hydrate through their owner validators. The five types also cover every inverse
 * and redo action those entries can carry.
 */
function createGainEnvelopeReplayContracts(): readonly SessionActionContract[] {
    return [
        createOwnerEntryReplayContract('setClipGainEnvelope'),
        createOwnerEntryReplayContract('addGainEnvelopePoint'),
        createOwnerEntryReplayContract('removeGainEnvelopePoint'),
        createOwnerEntryReplayContract('resetClipGainEnvelope'),
        createOwnerEntryReplayContract('toggleClipGainEnvelope'),
    ];
}

function createMarkerAndSectionReplayContracts(): readonly SessionActionContract[] {
    return [
        createOwnerEntryReplayContract('moveMarker'),
        createOwnerEntryReplayContract('moveSection'),
        createOwnerEntryReplayContract('resizeSection'),
        createOwnerEntryReplayContract('reorderSection'),
        createEntryBeginningReplayContract('restoreSectionBeats'),
    ];
}

function createRecordingReplayContracts(): readonly SessionActionContract[] {
    return [
        createOwnerEntryReplayContract('commitRecording'),
        createOwnerEntryReplayContract('appendOverdubControllers'),
        createInternalReplayContract('removeOverdubControllers'),
    ];
}

function createTransportRenderBranchAndPointReplayContracts(): readonly SessionActionContract[] {
    return [
        {
            actionType: 'removeAutomationPoint',
            operationVersion: 1,
            role: 'forward',
            validateArguments: (payload: unknown) =>
                validateVersionedCommandArguments('removeAutomationPoint', payload) &&
                getHandlerByType('removeAutomationPoint')?.validateSessionActionArguments?.(payload) === true,
            validateEntry: (entry) => getHandlerByType('removeAutomationPoint')?.validateSessionEntry?.(entry) === true,
        },
        createInternalReplayContract('restorePunchRegion'),
        createInternalReplayContract('restoreMasterGain'),
        createInternalReplayContract('removeRenderedProjectSections'),
        createInternalReplayContract('deleteDrumPreviewBranches'),
    ];
}

function createClipEditingReplayContracts(): readonly SessionActionContract[] {
    return [
        createInternalReplayContract('restoreClipGlueState'),
        createInternalReplayContract('restoreCrossfadeClips'),
        createInternalReplayContract('restoreClipLoop'),
        createInternalReplayContract('restoreClipLoopLength'),
        createInternalReplayContract('restoreClipStretchState'),
    ];
}

function createMixerVcaSoloAdjustmentReplayContracts(): readonly SessionActionContract[] {
    return [
        createInternalReplayContract('restoreTrackSoloStates'),
        createInternalReplayContract('restoreAdjustmentLayerMutation'),
        createInternalReplayContract('removeAdjustmentRegion'),
    ];
}

function createTrackLifecycleAndStemReplayContracts(): readonly SessionActionContract[] {
    return [
        createInternalReplayContract('restoreTrack'),
        createInternalReplayContract('restoreTracks'),
        createInternalReplayContract('discardImportedStemSet'),
    ];
}

function createCapturedDeviceReplayContracts(): readonly SessionActionContract[] {
    return [
        createCapturedDeviceReplayContract('setBacteriaFactoryPatch'),
        createCapturedDeviceReplayContract('setCrustFactoryPreset'),
        createCapturedDeviceReplayContract('setGlutenFactoryPreset'),
        createCapturedDeviceReplayContract('setGrandBouleDeviceState'),
        createCapturedDeviceReplayContract('setGrinderFactoryPreset'),
        createCapturedDeviceReplayContract('setLevainIdentity'),
        createCapturedDeviceReplayContract('setProofPatchSelection'),
        createCapturedDeviceReplayContract('setToasterFactoryKit'),
        createCapturedDeviceReplayContract('setToasterMasterGain'),
    ];
}

function createReversibleReplayContracts(): readonly SessionActionContract[] {
    return [
        createReversibleReplayContract('relinkClipAudioSources'),
        createReversibleReplayContract('setClapAuxReturn'),
        createReversibleReplayContract('setClipDenoiseAudio'),
        createReversibleReplayContract('setClipFollowAction'),
        createReversibleReplayContract('setProjectPanLaw'),
        createReversibleReplayContract('setProjectTuning'),
    ];
}

/**
 * Not an agent command, but recorded loop takes and pad edits undo across a reload. The handler checks
 * the saved loop again when it replays.
 */
function createLoopSlotReplayContract(): SessionActionContract {
    return {
        actionType: 'editLoopStationSlot',
        operationVersion: 1,
        role: 'forward',
        validateArguments: (payload: unknown) => validateVersionedCommandArguments('editLoopStationSlot', payload),
    };
}

/**
 * Local actions and internal inverse actions are replayable session state, not
 * provider operations. Keep these contracts separate from executable discovery
 * while injecting them into the store-owned mirror at production registration.
 */
export function getInternalUndoSessionReplayContracts(): readonly SessionActionContract[] {
    return [
        ...createRecordingReplayContracts(),
        {
            actionType: 'insertAutomationLanePoints',
            operationVersion: 1,
            role: 'forward',
            validateArguments: (payload: unknown) =>
                validateVersionedCommandArguments('insertAutomationLanePoints', payload) &&
                getHandlerByType('insertAutomationLanePoints')?.validateSessionActionArguments?.(payload) === true,
            validateEntry: (entry) =>
                getHandlerByType('insertAutomationLanePoints')?.validateSessionEntry?.(entry) === true,
            restoreEntry: (entry) => getHandlerByType('insertAutomationLanePoints')?.restoreSessionEntry?.(entry),
        },
        ...createCapturedDeviceReplayContracts(),
        createInternalReplayContract('discardRecording'),
        createInternalReplayContract('restoreRecording'),
        createOwnerEntryReplayContract('editTempoMap'),
        ...createReversibleReplayContracts(),
        ...createVerticalZoomReplayContracts(),
        // Not agent commands, but a person's velocity transforms undo across a reload;
        // each handler's entry validator binds the result it wrote to the source it read.
        createOwnerEntryReplayContract('humanizeNotes'),
        createOwnerEntryReplayContract('scaleVelocities'),
        // Not agent commands either: a person's time insertion, chord-track edits, pattern instance edits, clip
        // reversal and unfreeze undo across a reload through their own entry validators.
        createOwnerEntryReplayContract('insertTime'),
        createOwnerEntryReplayContract('clearChordTrack'),
        createOwnerEntryReplayContract('toggleChordTrack'),
        createOwnerEntryReplayContract('moveChordEvent'),
        createOwnerEntryReplayContract('updateChordEvent'),
        createOwnerEntryReplayContract('removeChordEvent'),
        createOwnerEntryReplayContract('createPatternInstance'),
        createOwnerEntryReplayContract('detachPatternInstance'),
        createOwnerEntryReplayContract('reverseClip'),
        createOwnerEntryReplayContract('unfreezeTrack'),
        ...createMidiFxReplayContracts(),
        ...createGainEnvelopeReplayContracts(),
        ...createLoopAndSoloSafeReplayContracts(),
        createLoopSlotReplayContract(),
        ...createMarkerAndSectionReplayContracts(),
        ...createTransportBarsReplayContracts(),
        ...createTransportToggleReplayContracts(),
        ...createTransportRenderBranchAndPointReplayContracts(),
        ...createClipEditingReplayContracts(),
        ...createMixerVcaSoloAdjustmentReplayContracts(),
        ...createTrackLifecycleAndStemReplayContracts(),
        createInternalReplayContract('discardCreatedTrack'),
        createInternalReplayContract('discardDuplicatedClip'),
        createInternalReplayContract('discardDrawnClip'),
        createInternalReplayContract('restoreDevice'),
        createInternalReplayContract('restoreClipMoves'),
        createInternalReplayContract('restoreClip'),
        createInternalReplayContract('restoreClipPlacement'),
        createInternalReplayContract('restoreClipSplitState'),
        createInternalReplayContract('restoreStripSilenceState'),
        createInternalReplayContract('restoreAudioClipStartTrim'),
        createInternalReplayContract('restoreAudioClipSlip'),
        createInternalReplayContract('restoreDrawnClip'),
        createInternalReplayContract('restoreMidiClipNotes'),
        createInternalReplayContract('restoreChordTrackState'),
        createInternalReplayContract('restoreAutomationPointPresence'),
        createInternalReplayContract('removeTrackGainAutomationRange'),
        createInternalReplayContract('removeSendAutomationRange'),
        createInternalReplayContract('removeSendAutomationRanges'),
        createInternalReplayContract('removeAutomationLane'),
        createEntryBeginningReplayContract('restoreAutomationLanePoints'),
        createInternalReplayContract('restoreTimeOperationState'),
        createInternalReplayContract('restoreTimeSignatureChanges'),
        createInternalReplayContract('restoreCompRegionInterval'),
        createInternalReplayContract('restoreTempoEdit'),
        createInternalReplayContract('restoreTempoMapEdit'),
        // The guarded inverse of extractGroove; the extraction's own entry validator binds it.
        createInternalReplayContract('deleteGrooveTemplate'),
        // The guarded inverse of applyGroove; the application's own entry validator binds it.
        createInternalReplayContract('restoreGrooveAssignment'),
        // The guarded inverse and redo of detachPatternInstance; each names the link state it expects.
        createInternalReplayContract('restorePatternInstanceLink'),
        // The guarded inverse and redo of reverseClip; each names the buffer it expects the clip to hold.
        createInternalReplayContract('restoreReversedClip'),
        // The guarded inverse and redo of disableTrack; each names the state it expects, so a newer edit conflicts.
        createInternalReplayContract('restoreTrackDisabled'),
        // The guarded inverse and redo of unfreezeTrack; each names the freeze state it expects, so a newer edit conflicts.
        createInternalReplayContract('restoreFreezeState'),
    ];
}
