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

describe('macroReplayPayloadResetByActionType for global time edits', () => {
    it('drops the recorded replay plan so playback plans fresh identities', () => {
        const deleted: Extract<AppAction, { type: 'deleteTime' }> = {
            type: 'deleteTime',
            payload: {
                startBeat: 0,
                endBeat: 8,
                replayPlan: {
                    version: 1,
                    operation: { type: 'delete', startBeat: 0, endBeat: 8 },
                    clips: [],
                    midi: { version: 1, notes: [] },
                },
            },
        };
        const duplicated: Extract<AppAction, { type: 'duplicateTimeRange' }> = {
            type: 'duplicateTimeRange',
            payload: {
                startBeat: 0,
                endBeat: 8,
                replayPlan: {
                    version: 1,
                    operation: { type: 'duplicate', startBeat: 0, endBeat: 8 },
                    clips: [],
                    midi: { version: 1, notes: [] },
                },
            },
        };

        expect(macroReplayPayloadResetByActionType.deleteTime(deleted)).toEqual({
            type: 'deleteTime',
            payload: { startBeat: 0, endBeat: 8 },
        });
        expect(macroReplayPayloadResetByActionType.duplicateTimeRange(duplicated)).toEqual({
            type: 'duplicateTimeRange',
            payload: { startBeat: 0, endBeat: 8 },
        });
    });
});
