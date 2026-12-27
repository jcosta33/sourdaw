import { describe, expect, it } from 'vitest';

import { type ProjectContext } from '../../models/ProjectContext';
import { describePendingActionConfirmation } from '../describePendingActionConfirmation';
import { describePlannedAction } from '../describePlannedAction';

const context: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 0,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 16,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    masterGain: 0.8,
    tracks: [],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

describe('describePendingActionConfirmation', () => {
    it('words an action type with no exact reading as its planned-action description', () => {
        const action = { type: 'togglePlayback' } as const;

        const { actionLabels } = describePendingActionConfirmation({ actions: [action], context, prompt: 'play' });

        expect(actionLabels).toEqual([describePlannedAction({ action, context })]);
    });

    it('names each chord with its bar and length on the card', () => {
        const { actionLabels, content } = describePendingActionConfirmation({
            actions: [
                { type: 'addChordEvent', payload: { beat: 0, root: 0, quality: 'major' } },
                { type: 'addChordEvent', payload: { beat: 4, root: 5, quality: 'major' } },
                { type: 'addChordEvent', payload: { beat: 8, root: 7, quality: 'major' } },
            ],
            context,
            prompt: 'Add C, F and G chords at bars 1, 2 and 3',
        });

        const expected = [
            'Add C major chord at bar 1 (1.1.1), length 1.0.0, planned in 4/4',
            'Add F major chord at bar 2 (2.1.1), length 1.0.0, planned in 4/4',
            'Add G major chord at bar 3 (3.1.1), length 1.0.0, planned in 4/4',
        ];
        expect(actionLabels).toEqual(expected);
        for (const label of expected) {
            expect(content).toContain(`- **addChordEvent**: ${label}`);
        }
    });

    it('names the meter a chord was counted in beside a meter change', () => {
        const { actionLabels } = describePendingActionConfirmation({
            actions: [
                { type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } },
                { type: 'addChordEvent', payload: { beat: 4, root: 0, quality: 'major' } },
            ],
            context,
            prompt: 'change to 3/4 and add a C chord at beat 4',
        });

        expect(actionLabels[1]).toBe('Add C major chord at bar 2 (2.1.1), length 1.0.0, planned in 4/4');
    });

    it('words a created bus exactly, and as planned when it carries no identity', () => {
        const { actionLabels } = describePendingActionConfirmation({
            actions: [
                { type: 'createBus', payload: { busId: 'bus-1', name: 'Drum Bus' } },
                { type: 'createBus', payload: { name: 'Anonymous Bus' } },
            ],
            context,
            prompt: 'add buses',
        });

        expect(actionLabels[0]).toBe('Create bus "Drum Bus" (bus-1)');
        expect(actionLabels[1]).toBe(
            describePlannedAction({ action: { type: 'createBus', payload: { name: 'Anonymous Bus' } }, context })
        );
    });
});
