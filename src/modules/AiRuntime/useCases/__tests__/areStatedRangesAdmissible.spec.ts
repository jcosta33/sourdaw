import { beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { type AppAction } from '#/utils/handlerContract';

import { type AgentRunScope } from '../../models/AgentRun';
import { type ProjectContext } from '../../models/ProjectContext';
import { areStatedRangesAdmissible } from '../areStatedRangesAdmissible';

const at = (startBeat: number, endBeat = startBeat): AgentRunScope['targetRanges'] => [{ startBeat, endBeat }];

const clip = (id: string, startBeat: number, endBeat: number) => ({ id, startBeat, endBeat });
const context = {
    tracks: [{ id: 'track-bass', clips: [clip('clip-verse', 0, 16), clip('clip-hook', 16, 32)] }],
} as unknown as Pick<ProjectContext, 'tracks'>;

const mute: AppAction = { type: 'muteTrack', payload: { trackId: 'track-bass', muted: true } };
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

    it('compares nothing for beats grounding already held to the request', () => {
        expect(judge([marker], at(8), true)).toBe(true);
    });

    it.each([
        { second: 'covered', startBeat: 2, admissible: true },
        { second: 'outside', startBeat: 8, admissible: false },
    ])('answers $admissible while the note of the second action is $second', ({ startBeat, admissible }) => {
        expect(judge([notesAt(1), notesAt(startBeat)], at(0, 4))).toBe(admissible);
    });

    it.each([
        { stated: at(0, 16), admissible: true },
        { stated: at(0, 8), admissible: false },
        { stated: [...at(0, 8), ...at(8, 16)], admissible: false },
    ])('answers $admissible for a whole clip from 0 to 16 with $stated stated', ({ stated, admissible }) => {
        expect(judge([transpose], stated)).toBe(admissible);
    });

    it.each([
        { stated: at(8, 24), admissible: true },
        { stated: at(8, 16), admissible: false },
    ])('answers $admissible for a clip nudged to beats 8 to 24 with $stated stated', ({ stated, admissible }) => {
        expect(judge([nudge], stated)).toBe(admissible);
    });

    it('refuses a clip whose span an earlier action of the batch moved', () => {
        expect(judge([nudge, transpose], at(0, 32))).toBe(false);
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
