// MIDI/useCases — public contract surface for cross-module use-case access.
// Re-exports only from files within this folder. See docs/architecture/03-typescript-module.md §3.3.

// ── Arpeggiator ───────────────────────────────────────────────────────────────
export { matchesArpeggioProjection } from './matchesArpeggioProjection';
export { projectArpeggio } from './projectArpeggio';
export { readArpeggioSettings } from './readArpeggioSettings';

export { stampChord } from './chordStamps/stampChord';
export { removeNotesByIds } from './chordStamps/removeNotesByIds';
export { CHORD_TYPE_KEYS } from './chordStamps/CHORD_TYPE_KEYS';

// ── Chord Track ───────────────────────────────────────────────────────────────
export { addChordEvent } from './chordTrack/addChordEvent';
export { clearChordTrack } from './chordTrack/clearChordTrack';
export { createChordPitchProjector } from './chordTrack/createChordPitchProjector';
export { getChordAtBeat } from './chordTrack/getChordAtBeat';
export { moveChordEvent } from './chordTrack/moveChordEvent';
export { removeChordEvent } from './chordTrack/removeChordEvent';
export { replaceChordTrackState } from './chordTrack/replaceChordTrackState';
export { readLegacyChordTrackMigration } from './readLegacyChordTrackMigration';
export { toggleChordTrack } from './chordTrack/toggleChordTrack';
export { updateChordEvent } from './chordTrack/updateChordEvent';

export { getChordTrackHandlers } from './getChordTrackHandlers';

// ── Note Creation ─────────────────────────────────────────────────────────────
export { appendRecordedMidiNote } from './appendRecordedMidiNote';
export { createMidiNote } from './createMidiNote';
export { isValidMidiNoteSnapshot } from './isValidMidiNoteSnapshot';
export { decodeMidiClipDataSnapshots } from './midiClipData/decodeMidiClipDataSnapshots';
export { isExactMidiClipDataActionSnapshot } from './midiClipData/isExactMidiClipDataActionSnapshot';
export { commitRecordedControllers } from './recordedControllerTake/commitRecordedControllers';
export { countSettledOverdubPasses } from './recordedControllerTake/countSettledOverdubPasses';
export { discardRecordedControllers } from './recordedControllerTake/discardRecordedControllers';
export { endRecordedControllerTake } from './recordedControllerTake/endRecordedControllerTake';
export { isOverdubLanding } from './recordedControllerTake/isOverdubLanding';
export { planRecordedControllers } from './recordedControllerTake/planRecordedControllers';
export { takePendingOverdubPass } from './recordedControllerTake/takePendingOverdubPass';
export { waitForOverdubLanding } from './recordedControllerTake/waitForOverdubLanding';

// ── File I/O ──────────────────────────────────────────────────────────────────
export { downloadMidiFile } from './exportMidiFile';
export { readMidiFile } from './importMidiFile';

// ── Formatting ────────────────────────────────────────────────────────────────
export { formatChordName } from './formatChordName';

// ── State Accessors ───────────────────────────────────────────────────────────
export { getMidiStoreState } from './getMidiStoreState';
export { serializeMidiStateForClips } from './serializeMidiStateForClips';
export { mergeImportedMidiClipNotes } from './mergeImportedMidiClipNotes';
export { setMidiStoreState } from './setMidiStoreState';
export { hydrateMidiProjectState } from './hydrateMidiProjectState';
export { resetMidiStoreForProject } from './resetMidiStoreForProject';
export { shouldPlayMidiEvent } from './shouldPlayMidiEvent';
export { duplicateMidiClipData } from './midiClipData/duplicateMidiClipData';
export { glueMidiClipData } from './midiClipData/glueMidiClipData';
export { canPrepareMidiClipGlueState } from './midiClipData/canPrepareMidiClipGlueState';
export { prepareMidiClipFanOutState } from './midiClipData/prepareMidiClipFanOutState';
export { isValidMidiClipGlueTransition } from './midiClipData/isValidMidiClipGlueTransition';
export { prepareMidiClipGlueState } from './midiClipData/prepareMidiClipGlueState';
export { projectMidiClipWindow } from './midiClipData/projectMidiClipWindow';
export { projectFrozenMidiTakeWindow } from './midiClipData/projectFrozenMidiTakeWindow';
export { replaceFrozenMidiTakeRow } from './midiClipData/replaceFrozenMidiTakeRow';
export { sliceMidiTakeNoteForEdit } from './midiClipData/sliceMidiTakeNoteForEdit';
export { projectMidiNoteMenuTransform } from './midiNoteTransforms/projectMidiNoteMenuTransform';
export { projectMidiClipPlayback } from './midiClipData/projectMidiClipPlayback';
export { snapshotMidiClipData } from './midiClipData/snapshotMidiClipData';
export { projectClipControllerEvents } from './midiClipData/projectClipControllerEvents';
export { projectClipControllerRestore } from './midiClipData/projectClipControllerRestore';
export { projectChannelBend } from './midiClipData/projectChannelBend';
export { projectChasedRegisteredParameters } from './midiClipData/projectChasedRegisteredParameters';
export { decodeRegisteredParameterState } from './midiClipData/decodeRegisteredParameterState';
export { midiClipGlueStateMatches } from './midiClipData/midiClipGlueStateMatches';
export { restoreMidiClipGlueState } from './midiClipData/restoreMidiClipGlueState';
export { removeMidiClipData } from './midiClipData/removeMidiClipData';
export { restoreMidiClipData } from './midiClipData/restoreMidiClipData';
export { prepareMidiClipSplit } from './midiClipData/prepareMidiClipSplit';
export { midiClipSplitStateMatches } from './midiClipData/midiClipSplitStateMatches';
export { restoreMidiClipSplitState } from './midiClipData/restoreMidiClipSplitState';

export { adaptGrooveTemplateForConsumer } from './grooveTemplates/adaptGrooveTemplateForConsumer';
export { applyGrooveTemplate } from './grooveTemplates/applyGrooveTemplate';
export { assignGrooveTemplate } from './grooveTemplates/assignGrooveTemplate';
export { createGrooveMidiEventProjector } from './grooveTemplates/createGrooveMidiEventProjector';
export { createGrooveTemplate } from './grooveTemplates/createGrooveTemplate';
export { deleteGrooveTemplate } from './grooveTemplates/deleteGrooveTemplate';
export { extractGrooveTemplate } from './grooveTemplates/extractGrooveTemplate';
export { getGrooveAssignment } from './grooveTemplates/getGrooveAssignment';
export { getGrooveExtractionActionErrorCode } from './grooveTemplates/getGrooveExtractionActionErrorCode';
export { getScopedGrooveAssignment } from './grooveTemplates/getScopedGrooveAssignment';
export { getScopedGrooveConsumerId } from './grooveTemplates/getScopedGrooveConsumerId';
export { getCanonicalGrooveTemplateKey } from './grooveTemplates/getCanonicalGrooveTemplateKey';
export { getGrooveSourceClipName } from './grooveTemplates/getGrooveSourceClipName';
export { resolveGrooveExtractionTemplateId } from './grooveTemplates/resolveGrooveExtractionTemplateId';
export { getGrooveTemplate } from './grooveTemplates/getGrooveTemplate';
export { getSupportedGrooveSubdivisions } from './grooveTemplates/getSupportedGrooveSubdivisions';
export { getStraightGrooveTemplateId } from './grooveTemplates/getStraightGrooveTemplateId';
export { listApplicableGrooveTemplates } from './grooveTemplates/listApplicableGrooveTemplates';
export { hydrateGrooveTemplates } from './grooveTemplates/hydrateGrooveTemplates';
export { previewGrooveTemplate } from './grooveTemplates/previewGrooveTemplate';
export { prepareGrooveExtraction } from './grooveTemplates/prepareGrooveExtraction';
export { projectClipMidiEvents } from './grooveTemplates/projectClipMidiEvents';
export { projectCommittedGroove } from './grooveTemplates/projectCommittedGroove';
export { renameGrooveTemplate } from './grooveTemplates/renameGrooveTemplate';
export { restoreDeletedGrooveTemplate } from './grooveTemplates/restoreDeletedGrooveTemplate';
export { markGrooveTemplateProjectWrite } from './grooveTemplates/markGrooveTemplateProjectWrite';
export { restoreGrooveAssignment } from './grooveTemplates/restoreGrooveAssignment';
export { snapshotGrooveTemplateDeletion } from './grooveTemplates/snapshotGrooveTemplateDeletion';

// ── MIDI Events ───────────────────────────────────────────────────────────────
export { addMidiCC } from './midiEvent/addMidiCC';
export { addPitchBend } from './midiEvent/addPitchBend';
export { resolveMidiControlPointFloor } from './midiEvent/resolveMidiControlPointFloor';
export { moveMidiCC } from './midiEvent/moveMidiCC';
export { movePitchBend } from './midiEvent/movePitchBend';
export { removeMidiCC } from './midiEvent/removeMidiCC';
export { removePitchBend } from './midiEvent/removePitchBend';
export { restorePitchBend } from './midiEvent/restorePitchBend';
export { restoreMidiCCPoints } from './midiEvent/restoreMidiCCPoints';
export { revisitHandEditedCCReturns } from './midiEvent/revisitHandEditedCCReturns';
export { getHandEditedReturnFamily } from './midiEvent/getHandEditedReturnFamily';
export { removeHandEditedReturnFamily } from './midiEvent/removeHandEditedReturnFamily';
export { setNotePressure } from './midiEvent/setNotePressure';
export { setNoteSlide } from './midiEvent/setNoteSlide';
export { setNotePitchBend } from './midiEvent/setNotePitchBend';
export { resolveMidiNoteArticulationId } from './resolveMidiNoteArticulationId';
// Published because the composition root registers the articulation tables and
// velocity calibration device modules own.
export { articulationIdResolvers } from './articulationIdResolvers';
export { velocityCalibration } from './webMidiInput/velocityCalibration';
export { midiLearnRouting } from './webMidiInput/midiLearnRouting';

// ── MIDI Note CRUD ────────────────────────────────────────────────────────────
export { addMidiNote } from './midiNoteCrud/addMidiNote';
export { appendMidiNotes } from './midiNoteCrud/appendMidiNotes';
export { batchAddMidiNotes } from './midiNoteCrud/batchAddMidiNotes';
export { duplicateClipNotes } from './midiNoteCrud/duplicateClipNotes';
export { findEditableBaseMidiClip } from './midiNoteCrud/findEditableBaseMidiClip';
export { getNotesForClip } from './midiNoteCrud/getNotesForClip';
export { isMidiRowCoordinateCapture } from './midiNoteCrud/isMidiRowCoordinateCapture';
export { areMidiNoteSnapshotsEqual } from './midiNoteTransforms/areMidiNoteSnapshotsEqual';
export { getMidiClipNotesSnapshot } from './midiNoteTransforms/getMidiClipNotesSnapshot';
export { migrateAbsoluteMidiNotes } from './midiNoteCrud/migrateAbsoluteMidiNotes';
export { moveMidiNote } from './midiNoteCrud/moveMidiNote';
export { prepareClipMidiRowCoordinateShift } from './midiNoteCrud/prepareClipMidiRowCoordinateShift';
export { prepareClipMidiShiftTransaction } from './midiNoteCrud/prepareClipMidiShiftTransaction';
export { prepareMidiGlobalTimeTransaction } from './midiNoteCrud/prepareMidiGlobalTimeTransaction';
export { isValidMidiTimeStateRestorePlan } from './midiNoteCrud/isValidMidiTimeStateRestorePlan';
export { prepareMidiTimeStateRestore } from './midiNoteCrud/prepareMidiTimeStateRestore';
export { prepareMidiTimeShiftTransaction } from './midiNoteCrud/prepareMidiTimeShiftTransaction';
export { removeMidiNote } from './midiNoteCrud/removeMidiNote';
export { resizeMidiNote } from './midiNoteCrud/resizeMidiNote';
export { setNoteProbability } from './midiNoteCrud/setNoteProbability';
export { setNoteVelocity } from './midiNoteCrud/setNoteVelocity';
export { setNoteVelocities } from './midiNoteCrud/setNoteVelocities';
export { setNotesForClip } from './midiNoteCrud/setNotesForClip';
export { replaceMidiNotesIfUnchanged } from './midiNoteCrud/replaceMidiNotesIfUnchanged';
export { restoreMidiNoteMembershipIfUnchanged } from './midiNoteCrud/restoreMidiNoteMembershipIfUnchanged';
export { shiftClipMidiNotes } from './midiNoteCrud/shiftClipMidiNotes';
export { shiftMidiNotesAfterBeat } from './midiNoteCrud/shiftMidiNotesAfterBeat';
export { splitMidiNotesAtBeat } from './midiNoteCrud/splitMidiNotesAtBeat';

// ── MIDI Note Transforms ──────────────────────────────────────────────────────
export { humanizeNotes } from './midiNoteTransforms/humanizeNotes';
export { invertNotes } from './midiNoteTransforms/invertNotes';
export { joinNotes } from './midiNoteTransforms/joinNotes';
export { legatoNotes } from './midiNoteTransforms/legatoNotes';
export { describeShortMidiOverlapRemoval } from './midiNoteTransforms/describeShortMidiOverlapRemoval';
export { projectShortMidiOverlapRemoval } from './midiNoteTransforms/projectShortMidiOverlapRemoval';
export { projectSyncopatedArpeggio } from './midiNoteTransforms/projectSyncopatedArpeggio';
export { projectDrumPreviewCandidateNotes } from './midiNoteTransforms/projectDrumPreviewCandidateNotes';
export { restoreMidiClipNotes } from './midiNoteTransforms/restoreMidiClipNotes';
export { projectMidiNotesByClipIdThroughRestores } from './midiNoteTransforms/projectMidiNotesByClipIdThroughRestores';
export { quantizeNoteLengths } from './midiNoteTransforms/quantizeNoteLengths';
export { quantizeNotes } from './midiNoteTransforms/quantizeNotes';
export { retrogradeNotes } from './midiNoteTransforms/retrogradeNotes';
export { scaleAllVelocities } from './midiNoteTransforms/scaleAllVelocities';
export { scaleVelocities } from './midiNoteTransforms/scaleVelocities';
export { setAllVelocities } from './midiNoteTransforms/setAllVelocities';
export { splitNoteAtBeat } from './midiNoteTransforms/splitNoteAtBeat';
export { transposeNotes } from './midiNoteTransforms/transposeNotes';
export { snapClipToScale } from './snapClipToScale';

// ── Step Recording ────────────────────────────────────────────────────────────
export { hasActiveStepRecordingDependency } from './stepRecording/hasActiveStepRecordingDependency';
export { toggleStepRecording } from './stepRecording/toggleStepRecording';
export { stepRecordNoteOn } from './stepRecording/stepRecordNoteOn';
export { stepRecordNoteOff } from './stepRecording/stepRecordNoteOff';
export { stepRecordAdvance } from './stepRecording/stepRecordAdvance';
export { stepRecordRetreat } from './stepRecording/stepRecordRetreat';
export { stepRecordStepUp } from './stepRecording/stepRecordStepUp';
export { stepRecordStepDown } from './stepRecording/stepRecordStepDown';
export { setStepRecordBeat } from './stepRecording/setStepRecordBeat';
export { toggleStepRecordingForClip } from './stepRecording/toggleStepRecordingForClip';

export { getMidiNoteTransformHandlers } from './getMidiNoteTransformHandlers';
export { projectPianoRollTakeNotes } from './midiClipData/projectPianoRollTakeNotes';
export { clearPianoRollSelection } from './clearPianoRollSelection';
export { readPianoRollSelection } from './readPianoRollSelection';
export { setPianoRollSelection } from './setPianoRollSelection';
export { setPianoRollGridSnap } from './setPianoRollGridSnap';
export { getMidiTransformProtocolContract } from './getMidiTransformProtocolContract';
export { getMidiGrooveHandlers } from './getMidiGrooveHandlers';

export { strumNotes } from './strumNotes/strumNotes';
export { restoreStrumOriginals } from './strumNotes/restoreStrumOriginals';

// ── Chord Track Transposition ─────────────────────────────────────────────────
export { transposeForChordTrack } from './transposeForChordTrack';

// ── WebMIDI Note Input ────────────────────────────────────────────────────────
export { initWebMidi } from './webMidiInput/initWebMidi';
export { setWebMidiRealtimeProcessor } from './webMidiInput/setWebMidiRealtimeProcessor';
export { setWebMidiRuntimeEventBus } from './webMidiInput/setWebMidiRuntimeEventBus';
export { setRecordingMidiAdmissionPort } from './webMidiInput/recordingMidiAdmissionPort';
export { prepareRecordedControllersCommit } from './recordedControllerTake/prepareRecordedControllersCommit';
export { captureRecordedControllerRetirement } from './recordedControllerTake/captureRecordedControllerRetirement';
export { setMidiInputTrack } from './webMidiInput/setMidiInputTrack';
export { getMidiInputTrack } from './webMidiInput/getMidiInputTrack';
export { getMidiInputTrackOwnerId } from './webMidiInput/getMidiInputTrackOwnerId';
export { getMidiInputTrackRevision } from './webMidiInput/getMidiInputTrackRevision';
export { selectMidiInput } from './webMidiInput/selectMidiInput';
export { destroyWebMidi } from './webMidiInput/destroyWebMidi';
export { resetMidiState } from './webMidiInput/resetMidiState';
export { resolveLiveInputNoteReceiver } from './webMidiInput/resolveLiveInputNoteReceiver';
export { panicLiveNotes } from './webMidiInput/panicLiveNotes';
export { triggerLiveNoteOn } from './triggerLiveNoteOn';
export { sealHeldRecordedMidiNotes } from './webMidiInput/sealHeldRecordedMidiNotes';
export { captureEventPositionAt } from './webMidiInput/captureEventBeat';
export { triggerLiveNoteOff } from './triggerLiveNoteOff';
export { getWebMidiInputHandlers } from './getWebMidiInputHandlers';

// ── MIDI Effect Plugins ───────────────────────────────────────────────────────
export { MIDI_EFFECT_FACTORIES } from './midiEffectPlugins/registry';
export { locatePianoRollSelectionWindows } from './locatePianoRollSelectionWindows';

export { setMonitoredSynthVoicePort } from './webMidiInput/liveSynthOnsetPort';
