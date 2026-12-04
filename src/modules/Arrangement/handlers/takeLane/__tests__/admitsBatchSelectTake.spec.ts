import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { admitsBatchSelectTake } from '../admitsBatchSelectTake';

type SelectTakeAction = Extract<AppAction, { type: 'selectTake' }>;

const select = (trackId: string, takeId: string): SelectTakeAction => ({
    type: 'selectTake',
    payload: { trackId, takeId },
});
const neutral: AppAction = { type: 'renameTrack', payload: { trackId: 'track', name: 'T' } };

function admits(action: SelectTakeAction, ...others: AppAction[]): boolean {
    return admitsBatchSelectTake(action, { actions: [action, ...others], actionIndex: 0 });
}

function withPayload(type: AppAction['type'], payload: Record<string, unknown>): AppAction {
    return { type, payload } as unknown as AppAction;
}

describe('admitsBatchSelectTake', () => {
    it('admits a single action', () => {
        expect(admitsBatchSelectTake(select('track', 'b'))).toBe(true);
        expect(admits(select('track', 'b'))).toBe(true);
    });

    it('admits selections of the same lane and of other lanes, and unrelated actions', () => {
        expect(admits(select('track', 'b'), select('track', 'c'))).toBe(true);
        expect(admits(select('track', 'b'), select('other', 'y'))).toBe(true);
        expect(admits(select('track', 'b'), neutral)).toBe(true);
    });

    it.each([
        'removeTrack',
        'replaceOriginalMidiTakeRow',
        'setCompRegion',
        'removeCompRegion',
        'restoreCompRegionInterval',
    ] as const)('refuses a selection next to %s on its track and admits it next to one on another track', (type) => {
        expect(admits(select('track', 'b'), withPayload(type, { trackId: 'track' }))).toBe(false);
        expect(admits(select('track', 'b'), withPayload(type, { trackId: 'other' }))).toBe(true);
    });

    it.each([
        'switchTrackAlternative',
        'deleteTrackAlternative',
        'restoreTrackAlternativeState',
        'createCompGroup',
        'commitRecording',
        'restoreRecording',
    ] as const)('refuses a selection next to %s on its track', (type) => {
        expect(admits(select('track', 'b'), withPayload(type, { trackId: 'track' }))).toBe(false);
        expect(admits(select('track', 'b'), withPayload(type, { trackId: 'other' }))).toBe(true);
    });

    it('refuses a selection next to a restored track that carries its lane', () => {
        const restore = withPayload('restoreTrack', { track: { id: 'track' }, takeLaneSnapshots: [] });
        expect(admits(select('track', 'b'), restore)).toBe(false);
    });

    it.each(['newProject', 'loadPreset', 'removeAllTracks', 'restoreTracks', 'undo', 'redo', 'playMacro'] as const)(
        'refuses a selection next to %s, which rewrites lanes without naming a track',
        (type) => {
            expect(admits(select('track', 'b'), withPayload(type, {}))).toBe(false);
        }
    );

    it('checks the actions before the selection too', () => {
        const selection = select('track', 'b');
        const removal = withPayload('removeTrack', { trackId: 'track' });
        expect(admitsBatchSelectTake(selection, { actions: [removal, selection], actionIndex: 1 })).toBe(false);
    });
});
