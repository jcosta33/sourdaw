import { beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type AgentRunScope } from '../../models/AgentRun';
import { type ProjectContext } from '../../models/ProjectContext';
import { areStatedRangesAdmissible } from '../areStatedRangesAdmissible';

const at = (startBeat: number, endBeat = startBeat): AgentRunScope['targetRanges'] => [{ startBeat, endBeat }];

const clip = (id: string, startBeat: number, endBeat: number) => ({ id, startBeat, endBeat });
const context = {
    tracks: [{ id: 'track-bass', clips: [clip('clip-verse', 0, 16), clip('clip-hook', 16, 32)] }],
} as unknown as Pick<ProjectContext, 'tracks'>;

const mute: AppAction = {
    type: 'muteTrack',
    payload: { trackId: 'track-bass', muted: true, expectedMuted: false },
};
const marker: AppAction = { type: 'addMarker', payload: { beat: 16, name: 'Chorus' } };
const transpose: AppAction = { type: 'transposeNotes', payload: { clipId: 'clip-verse', semitones: 12 } };
const nudge: AppAction = { type: 'nudgeClip', payload: { clipId: 'clip-verse', beats: 8 } };
const notesAt = (startBeat: number): AppAction => ({
    type: 'addNotes',
    payload: { clipId: 'clip-verse', notes: [{ pitch: 60, startBeat, duration: 1, velocity: 100 }] },
});

function judge(actions: readonly AppAction[], statedRanges: AgentRunScope['targetRanges'], requestTied = false) {
    return areStatedRangesAdmissible({ actions, statedRanges, requestTied, context });
}

describe('areStatedRangesAdmissible', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
    });

    it('admits any batch while the model states no range', () => {
        expect(judge([transpose], [])).toBe(true);
    });

    it.each([
        { stated: at(16), admissible: true },
        { stated: at(8, 24), admissible: true },
        { stated: at(8), admissible: false },
    ])('answers $admissible for a marker at beat 16 with $stated stated', ({ stated, admissible }) => {
        expect(judge([marker], stated)).toBe(admissible);
    });

    it('compares nothing for an ordinary plain-command batch whose commands state its place', () => {
        expect(judge([marker], at(8), true)).toBe(true);
    });

    it('ties an own-beats action in an ordinary batch and compares its beats otherwise', () => {
        registerHandlerMap(getTransportHandlers());
        const loop: AppAction = { type: 'setLoopRegion', payload: { startBeat: 0, endBeat: 4 } };

        expect(judge([loop], at(0), true)).toBe(true);
        expect(judge([loop], at(0))).toBe(false);
        expect(judge([loop], at(0, 4))).toBe(true);
    });

    it.each([
        { second: 'covered', beat: 2, admissible: true },
        { second: 'outside', beat: 8, admissible: false },
    ])('answers $admissible while the marker of the second action is $second', ({ beat, admissible }) => {
        const markerAt = (markerBeat: number): AppAction => ({
            type: 'addMarker',
            payload: { beat: markerBeat, name: 'Chorus' },
        });

        expect(judge([markerAt(1), markerAt(beat)], at(0, 4))).toBe(admissible);
    });

    it.each([
        { stated: at(0, 32), admissible: true },
        { stated: at(16, 32), admissible: false },
    ])('answers $admissible for a mute with no place and $stated stated', ({ stated, admissible }) => {
        expect(judge([mute], stated)).toBe(admissible);
    });

    it('accepts a mute beside a command whose place the stated range holds', () => {
        expect(judge([marker, mute], at(16, 32))).toBe(true);
    });

    it('refuses an action whose place the application cannot read', () => {
        expect(judge([{ type: 'duplicateClip', payload: { clipId: 'clip-verse' } }], at(0, 32))).toBe(false);
    });
});

describe('areStatedRangesAdmissible for clip and note edits', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
    });

    const newSpan = { trackId: 'track-bass', startBeat: 32, endBeat: 48, name: 'New' };
    const moveTo = { clipId: 'clip-verse', trackId: 'track-bass', startBeat: 32 };
    const edits: readonly AppAction[] = [
        notesAt(1),
        { type: 'addClip', payload: { id: 'clip-new', ...newSpan } },
        { type: 'drawClip', payload: { ...newSpan, type: 'midi', ripple: false } },
        {
            type: 'duplicateClipAt',
            payload: { clipId: 'clip-verse', destinationTrackId: 'track-bass', startBeat: 32 },
        },
        { type: 'moveClip', payload: moveTo },
        { type: 'moveClips', payload: { moves: [moveTo], ripple: false } },
        nudge,
        { type: 'trimClipStart', payload: { clipId: 'clip-verse', newStartBeat: 8 } },
        { type: 'trimClipEnd', payload: { clipId: 'clip-verse', newEndBeat: 8 } },
        { type: 'removeClip', payload: { clipId: 'clip-verse' } },
        transpose,
        { type: 'splitClip', payload: { clipId: 'clip-verse', beat: 8 } },
    ];

    it.each(edits)('refuses a range wider than what $type changes', (edit) => {
        expect(judge([edit], at(0, 64))).toBe(false);
    });

    it.each(edits)('admits $type while no range is stated', (edit) => {
        expect(judge([edit], [])).toBe(true);
    });

    it('refuses a punch point, which moves the punch region', () => {
        expect(judge([{ type: 'setPunchIn', payload: { beat: 8 } }], at(0, 16))).toBe(false);
    });
});
