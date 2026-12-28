// MIDI/stores — public contract surface for cross-module store access.
// Re-exports only from files within this folder. See docs/architecture/03-typescript-module.md §3.3.

export {
    defaultMidiStoreState,
    isValidMidiProbabilitySeed,
    isValidMidiNoteExpression,
    LEGACY_MIDI_PROBABILITY_SEED,
    midiStore,
    sanitizeMidiStoreState,
} from './midiStore';
export type { MidiStoreState } from './midiStore';

export {
    GROOVE_CONSUMER_TYPES,
    canonicalizeGrooveConsumerId,
    defaultGrooveTemplateState,
    grooveTemplateStore,
    isGrooveTemplateAssignment,
    isGrooveTemplateState,
    sanitizeGrooveTemplateState,
} from './grooveTemplateStore';
export type { GrooveConsumerType, GrooveTemplateAssignment, GrooveTemplateState } from './grooveTemplateStore';
export { grooveTemplateProjectRevisionStore } from './grooveTemplateProjectRevisionStore';

export { chordTrackStore, defaultChordTrackState, isChordTrackState } from './chordTrackStore';
export type { ChordTrackState } from './chordTrackStore';

export { stepRecordStore, defaultStepRecordState } from './stepRecordStore';
export type { StepRecordState } from './stepRecordStore';

export { pianoRollGridStore, defaultPianoRollGridState } from './pianoRollGridStore';
export type { PianoRollGridState } from './pianoRollGridStore';

export { webMidiStore, defaultWebMidiState } from './webMidiStore';
export { isFrozenMidiTakeSource } from './isFrozenMidiTakeSource';
export {
    frozenMidiTakeOccurrenceOriginBeat,
    frozenMidiTakeRepeatAt,
    frozenMidiTakeRepeats,
    frozenMidiTakeSourceBeat,
} from './frozenMidiTakeRepeats';
export type { FrozenMidiTakeFragment, FrozenMidiTakeRepeat } from './frozenMidiTakeRepeats';
export { projectFrozenMidiTakeWindow } from './projectFrozenMidiTakeWindow';
export { resolveFrozenMidiControllerPasses } from './resolveFrozenMidiControllerPasses';
export type { FrozenMidiTakeClip } from './resolveFrozenMidiControllerPasses';
export { selectMidiNotesForRecordingPass } from './selectMidiNotesForRecordingPass';
