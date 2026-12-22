import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { timelineEditingStore } from '#/modules/Arrangement/stores';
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
        { stated: at(0, 24), admissible: true },
        { stated: at(8, 24), admissible: false },
        { stated: at(0, 16), admissible: false },
    ])(
        'answers $admissible for a clip nudged from beats 0-16 to 8-24 with $stated stated',
        ({ stated, admissible }) => {
            expect(judge([nudge], stated)).toBe(admissible);
        }
    );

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

describe('areStatedRangesAdmissible for clip and note edits', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
    });

    afterEach(() => {
        timelineEditingStore.set({ ...timelineEditingStore.value!, rippleEditing: false });
    });

    const clips = [
        clip('clip-verse', 0, 16),
        { ...clip('clip-slipped', 16, 32), midiOffsetBeats: 4 },
        { ...clip('clip-looped', 0, 16), loopEnabled: true },
    ];
    const clipContext = { tracks: [{ id: 'track-bass', clips }] } as unknown as Pick<ProjectContext, 'tracks'>;
    const judgeEdit = (actions: readonly AppAction[], statedRanges: AgentRunScope['targetRanges']) =>
        areStatedRangesAdmissible({ actions, statedRanges, requestTied: false, context: clipContext });

    const noteIn = (clipId: string, startBeat: number, duration = 1): AppAction => ({
        type: 'addNotes',
        payload: { clipId, notes: [{ pitch: 60, startBeat, duration, velocity: 100 }] },
    });
    const newClip: AppAction = {
        type: 'addClip',
        payload: { id: 'clip-new', trackId: 'track-bass', startBeat: 32, endBeat: 48, name: 'New' },
    };
    const drawn = (ripple: boolean): AppAction => ({
        type: 'drawClip',
        payload: { trackId: 'track-bass', startBeat: 32, endBeat: 48, name: 'New', type: 'midi', ripple },
    });
    const remove = (ripple?: boolean): AppAction => ({ type: 'removeClip', payload: { clipId: 'clip-verse', ripple } });
    const moveVerse: AppAction = {
        type: 'moveClip',
        payload: { clipId: 'clip-verse', trackId: 'track-bass', startBeat: 32 },
    };
    const moveAllVerse: AppAction = {
        type: 'moveClips',
        payload: { moves: [{ clipId: 'clip-verse', trackId: 'track-bass', startBeat: 32 }], ripple: false },
    };
    const copyVerse: AppAction = {
        type: 'duplicateClipAt',
        payload: { clipId: 'clip-verse', destinationTrackId: 'track-bass', startBeat: 32 },
    };
    const trimVerseStart: AppAction = { type: 'trimClipStart', payload: { clipId: 'clip-verse', newStartBeat: 8 } };
    const trimVerseEnd: AppAction = { type: 'trimClipEnd', payload: { clipId: 'clip-verse', newEndBeat: 20 } };
    const split: AppAction = { type: 'splitClip', payload: { clipId: 'clip-verse', beat: 8 } };
    const punchIn: AppAction = { type: 'setPunchIn', payload: { beat: 8 } };
    const spans = [...at(0, 16), ...at(32, 48)];

    it.each([
        { edit: 'a note in a slipped clip, at its song beat', action: noteIn('clip-slipped', 6), stated: at(18, 19) },
        { edit: 'a note in a looped clip, over the clip span', action: noteIn('clip-looped', 0), stated: at(0, 16) },
        { edit: 'a clip start trimmed later', action: trimVerseStart, stated: at(0, 8) },
        { edit: 'a clip end trimmed later', action: trimVerseEnd, stated: at(16, 20) },
        { edit: 'a copy over the length of its source', action: copyVerse, stated: at(32, 48) },
        { edit: 'a moved clip, over the span it leaves and the span it lands on', action: moveVerse, stated: spans },
        { edit: 'moved clips, over the spans they leave and land on', action: moveAllVerse, stated: spans },
        { edit: 'a removal without ripple', action: remove(), stated: at(0, 16) },
        { edit: 'a drawn clip', action: drawn(false), stated: at(30, 50) },
    ])('admits $edit', ({ action, stated }) => {
        expect(judgeEdit([action], stated)).toBe(true);
    });

    it.each([
        { edit: 'a note in a slipped clip, at its media beat', action: noteIn('clip-slipped', 6), stated: at(6, 7) },
        { edit: 'a note a looped clip repeats', action: noteIn('clip-looped', 0), stated: at(0, 4) },
        { edit: 'a note that rings past the range', action: noteIn('clip-verse', 3, 4), stated: at(0, 4) },
        { edit: 'a note in a clip nothing holds', action: noteIn('clip-unknown', 0), stated: at(0, 64) },
        { edit: 'a move stated by its landing alone', action: moveVerse, stated: at(32, 48) },
        { edit: 'moved clips stated by their landing alone', action: moveAllVerse, stated: at(32, 48) },
        { edit: 'a removal that ripples', action: remove(true), stated: at(0, 32) },
        { edit: 'a drawn clip that ripples', action: drawn(true), stated: at(30, 50) },
        { edit: 'a split, which cuts the notes across it', action: split, stated: at(0, 16) },
        { edit: 'a punch point, which moves the punch region', action: punchIn, stated: at(0, 16) },
    ])('refuses $edit', ({ action, stated }) => {
        expect(judgeEdit([action], stated)).toBe(false);
    });

    it('reads the ripple preference for a removal that states none', () => {
        timelineEditingStore.set({ ...timelineEditingStore.value!, rippleEditing: true });

        expect(judgeEdit([remove()], at(0, 32))).toBe(false);
    });

    it.each([
        { startBeat: 0, admissible: true },
        { startBeat: 20, admissible: false },
    ])('answers $admissible for a note at $startBeat in a clip an earlier action creates', (row) => {
        expect(judgeEdit([newClip, noteIn('clip-new', row.startBeat)], at(32, 50))).toBe(row.admissible);
    });
});
