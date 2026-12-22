import { defaultPianoRollGridState, pianoRollGridStore } from '#/modules/MIDI/stores';

import { executeCommandAction } from '../executeCommandAction';
import { type CallableCommandEntry } from '../searchCommandRegistry';
import { getSelectedClipIdOfType } from '../selectionHelpers/getSelectedClipIdOfType';

/** MIDI commands — quantize, transpose, humanize, invert, arpeggiate. */
export const midiCommands: CallableCommandEntry[] = [
    {
        id: 'quantize-notes',
        label: 'Quantize Notes',
        description: 'Quantize MIDI notes in the selected clip to the grid',
        category: 'MIDI',
        getInapplicabilityReason: (context) =>
            getSelectedClipIdOfType('midi', context) ? null : 'Select a MIDI clip first.',
        action: (onCommitted?: () => void) => {
            const clipId = getSelectedClipIdOfType('midi');
            if (clipId) {
                const gridSize = (pianoRollGridStore.value ?? defaultPianoRollGridState).gridSnap;
                void executeCommandAction(onCommitted, { type: 'quantizeNotes', payload: { clipId, gridSize } });
            }
        },
    },
    {
        id: 'transpose-up',
        label: 'Transpose Up',
        description: 'Transpose notes up one semitone',
        category: 'MIDI',
        getInapplicabilityReason: (context) =>
            getSelectedClipIdOfType('midi', context) ? null : 'Select a MIDI clip first.',
        action: (onCommitted?: () => void) => {
            const clipId = getSelectedClipIdOfType('midi');
            if (clipId) {
                void executeCommandAction(onCommitted, { type: 'transposeNotes', payload: { clipId, semitones: 1 } });
            }
        },
    },
    {
        id: 'transpose-down',
        label: 'Transpose Down',
        description: 'Transpose notes down one semitone',
        category: 'MIDI',
        getInapplicabilityReason: (context) =>
            getSelectedClipIdOfType('midi', context) ? null : 'Select a MIDI clip first.',
        action: (onCommitted?: () => void) => {
            const clipId = getSelectedClipIdOfType('midi');
            if (clipId) {
                void executeCommandAction(onCommitted, { type: 'transposeNotes', payload: { clipId, semitones: -1 } });
            }
        },
    },
    {
        id: 'transpose-up-octave',
        label: 'Transpose Up Octave',
        description: 'Transpose notes up 12 semitones',
        category: 'MIDI',
        getInapplicabilityReason: (context) =>
            getSelectedClipIdOfType('midi', context) ? null : 'Select a MIDI clip first.',
        action: (onCommitted?: () => void) => {
            const clipId = getSelectedClipIdOfType('midi');
            if (clipId) {
                void executeCommandAction(onCommitted, { type: 'transposeNotes', payload: { clipId, semitones: 12 } });
            }
        },
    },
    {
        id: 'transpose-down-octave',
        label: 'Transpose Down Octave',
        description: 'Transpose notes down 12 semitones',
        category: 'MIDI',
        getInapplicabilityReason: (context) =>
            getSelectedClipIdOfType('midi', context) ? null : 'Select a MIDI clip first.',
        action: (onCommitted?: () => void) => {
            const clipId = getSelectedClipIdOfType('midi');
            if (clipId) {
                void executeCommandAction(onCommitted, { type: 'transposeNotes', payload: { clipId, semitones: -12 } });
            }
        },
    },
    {
        id: 'humanize-notes',
        label: 'Humanize Notes',
        description: 'Add subtle timing and velocity variation',
        category: 'MIDI',
        getInapplicabilityReason: (context) =>
            getSelectedClipIdOfType('midi', context) ? null : 'Select a MIDI clip first.',
        action: (onCommitted?: () => void) => {
            const clipId = getSelectedClipIdOfType('midi');
            if (clipId) {
                void executeCommandAction(onCommitted, { type: 'humanizeNotes', payload: { clipId, amount: 0.3 } });
            }
        },
    },
    {
        id: 'invert-notes',
        label: 'Invert Notes',
        description: 'Mirror MIDI notes around the center pitch',
        category: 'MIDI',
        getInapplicabilityReason: (context) =>
            getSelectedClipIdOfType('midi', context) ? null : 'Select a MIDI clip first.',
        action: (onCommitted?: () => void) => {
            const clipId = getSelectedClipIdOfType('midi');
            if (clipId) {
                void executeCommandAction(onCommitted, { type: 'invertNotes', payload: { clipId } });
            }
        },
    },
    {
        id: 'arpeggiate',
        label: 'Arpeggiate MIDI',
        description: 'Arpeggiate the selected MIDI clip (up/down/random patterns)',
        category: 'MIDI',
        getInapplicabilityReason: (context) =>
            getSelectedClipIdOfType('midi', context) ? null : 'Select a MIDI clip first.',
        action: (onCommitted?: () => void) => {
            const clipId = getSelectedClipIdOfType('midi');
            if (clipId) {
                void executeCommandAction(onCommitted, { type: 'arpeggiate', payload: { clipId } });
            }
        },
    },
    {
        id: 'clear-all-midi-mappings',
        label: 'Clear All MIDI Mappings',
        description: 'MIDI panic: remove every MIDI Learn mapping and cancel any in-progress learn',
        category: 'MIDI',
        action: { type: 'clearAllMidiMappings' },
    },
];
