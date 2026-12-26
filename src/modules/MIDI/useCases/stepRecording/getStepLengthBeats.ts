import { defaultPianoRollGridState, pianoRollGridStore } from '../../stores/pianoRollGridStore';

/** Length of one step-input note, rest or cursor move: the piano roll's Snap. */
export function getStepLengthBeats(): number {
    return (pianoRollGridStore.value ?? defaultPianoRollGridState).gridSnap;
}
