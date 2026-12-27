import { logger } from '#/infra/logger/appLogger';
import { getLastClipEndBeat } from '#/modules/Arrangement/useCases';
import { panicAllNotes, seekPlayhead } from '#/modules/Transport/useCases';

import { type CallableCommandEntry } from '../searchCommandRegistry';
import { goToNextMarker } from '../selectionHelpers/goToNextMarker';
import { goToPreviousMarker } from '../selectionHelpers/goToPreviousMarker';

/** Transport commands — play, stop, record, loop, metronome, seek. */
export const transportCommands: CallableCommandEntry[] = [
    {
        id: 'toggle-playback',
        label: 'Play / Pause',
        description: 'Toggle transport playback',
        category: 'Transport',
        shortcut: 'Space',
        action: { type: 'togglePlayback' },
    },
    {
        id: 'stop',
        label: 'Stop',
        description: 'Stop and return to start',
        category: 'Transport',
        shortcut: 'Esc',
        action: { type: 'stopPlayback' },
    },
    {
        id: 'toggle-recording',
        label: 'Toggle Recording',
        description: 'Start or stop recording',
        category: 'Transport',
        shortcut: 'R',
        action: { type: 'toggleRecording' },
    },
    {
        id: 'toggle-loop',
        label: 'Toggle Loop',
        description: 'Enable or disable loop',
        category: 'Transport',
        shortcut: 'L',
        action: { type: 'toggleLoop' },
    },
    {
        id: 'toggle-metronome',
        label: 'Toggle Metronome',
        description: 'Enable or disable metronome',
        category: 'Transport',
        shortcut: 'M',
        action: { type: 'toggleMetronome' },
    },
    {
        id: 'go-to-start',
        label: 'Go to Start',
        description: 'Move playhead to beat 0',
        category: 'Transport',
        shortcut: 'Home',
        action: (onCommitted?: () => void) => {
            void seekPlayhead(0);
            onCommitted?.();
        },
    },
    {
        id: 'go-to-end',
        label: 'Go to End',
        description: 'Move playhead to last clip end',
        category: 'Transport',
        shortcut: 'End',
        action: (onCommitted?: () => void) => {
            void seekPlayhead(getLastClipEndBeat());
            onCommitted?.();
        },
    },
    {
        id: 'next-marker',
        label: 'Next Marker or Section',
        description: 'Jump to the next marker or section',
        category: 'Transport',
        shortcut: ']',
        action: (onCommitted?: () => void) => {
            goToNextMarker();
            onCommitted?.();
        },
    },
    {
        id: 'prev-marker',
        label: 'Previous Marker or Section',
        description: 'Jump to the previous marker or section',
        category: 'Transport',
        shortcut: '[',
        action: (onCommitted?: () => void) => {
            goToPreviousMarker();
            onCommitted?.();
        },
    },
    {
        id: 'next-section',
        label: 'Next Section',
        description: 'Move the playhead to the next section in musical order',
        category: 'Transport',
        action: { type: 'navigateSection', payload: { direction: 'next' } },
    },
    {
        id: 'prev-section',
        label: 'Previous Section',
        description: 'Move the playhead to the previous section in musical order',
        category: 'Transport',
        action: { type: 'navigateSection', payload: { direction: 'previous' } },
    },
    {
        id: 'panic-all-notes',
        label: 'MIDI Panic — All Notes Off',
        description: 'Force every held note to release: live MIDI input, every instrument, Yeast racks and Crumbs',
        category: 'Transport',
        shortcut: 'Shift+Esc',
        action: (onCommitted?: () => void) => {
            void panicAllNotes()
                .then(onCommitted)
                .catch((error: unknown) => {
                    logger.error(new Error('MIDI panic failed', { cause: error }));
                });
        },
    },
];
