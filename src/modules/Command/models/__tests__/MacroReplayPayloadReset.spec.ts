import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { macroReplayPayloadResetByActionType } from '../MacroReplayPayloadReset';

describe('macroReplayPayloadResetByActionType for addNotes', () => {
    it('strips recorded note ids while preserving clipId and note fields without mutating the input', () => {
        const recorded: Extract<AppAction, { type: 'addNotes' }> = {
            type: 'addNotes',
            payload: {
                clipId: 'clip-1',
                notes: [
                    {
                        id: 'note-recorded-1',
                        pitch: 60,
                        startBeat: 0,
                        duration: 4,
                        velocity: 100,
                        probability: 100,
                    },
                    {
                        id: 'note-recorded-2',
                        pitch: 64,
                        startBeat: 1.5,
                        duration: 0.5,
                        velocity: 88,
                        probability: 75,
                    },
                ],
            },
        };
        const snapshot = structuredClone(recorded);

        const reset = macroReplayPayloadResetByActionType.addNotes(recorded);

        expect(reset).toEqual({
            type: 'addNotes',
            payload: {
                clipId: 'clip-1',
                notes: [
                    {
                        pitch: 60,
                        startBeat: 0,
                        duration: 4,
                        velocity: 100,
                        probability: 100,
                    },
                    {
                        pitch: 64,
                        startBeat: 1.5,
                        duration: 0.5,
                        velocity: 88,
                        probability: 75,
                    },
                ],
            },
        });
        expect(reset.type).toBe('addNotes');
        if (reset.type !== 'addNotes') {
            throw new Error(`Expected addNotes, got ${reset.type}`);
        }
        for (const note of reset.payload.notes) {
            expect('id' in note).toBe(false);
        }
        expect(recorded).toEqual(snapshot);
    });

    it('preserves notes that already omit id and handles empty note lists', () => {
        const withoutIds: Extract<AppAction, { type: 'addNotes' }> = {
            type: 'addNotes',
            payload: {
                clipId: 'clip-2',
                notes: [{ pitch: 67, startBeat: 0, duration: 2 }],
            },
        };
        const empty: Extract<AppAction, { type: 'addNotes' }> = {
            type: 'addNotes',
            payload: {
                clipId: 'clip-3',
                notes: [],
            },
        };

        expect(macroReplayPayloadResetByActionType.addNotes(withoutIds)).toEqual(withoutIds);
        expect(macroReplayPayloadResetByActionType.addNotes(empty)).toEqual(empty);
    });
});
