import { describe, expect, it, vi } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { handleDisableTrack } from '../disableTrack';
import { isDisableTrackSessionEntry } from '../isDisableTrackSessionEntry';

type DisableAction = Extract<AppAction, { type: 'disableTrack' }>;

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn<() => { tracks: { id: string; disabled: boolean; kind?: string }[] } | null>(() => ({
        tracks: [
            { id: 't1', disabled: false },
            { id: 'master', kind: 'master', disabled: false },
        ],
    })),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

const forward: DisableAction = { type: 'disableTrack', payload: { trackId: 't1', disabled: true } };
// The entry the handler records for a track that is enabled, so a drift between describe and the
// validator turns the acceptance case red.
const described = handleDisableTrack.describe(forward);
if (!described.inverseAction || !described.redoAction) {
    throw new Error('disableTrack described no guarded inverse and redo for an enabled track');
}
const inverse: AppAction = described.inverseAction;
const redo: AppAction = described.redoAction;

function restoreDisabled(trackId: string, expected: boolean, replacement: boolean): AppAction {
    return { type: 'restoreTrackDisabled', payload: { trackId, expected, replacement } };
}

describe('isDisableTrackSessionEntry', () => {
    it('accepts the entry the handler describes', () => {
        expect(inverse).toMatchObject({ type: 'restoreTrackDisabled' });
        expect(redo).toMatchObject({ type: 'restoreTrackDisabled' });
        expect(isDisableTrackSessionEntry({ action: forward, inverseAction: inverse, redoAction: redo })).toBe(true);
    });

    it('refuses a saved disable of the master track', () => {
        expect(
            isDisableTrackSessionEntry({
                action: { type: 'disableTrack', payload: { trackId: 'master', disabled: true } },
                inverseAction: restoreDisabled('master', true, false),
                redoAction: restoreDisabled('master', false, true),
            })
        ).toBe(false);
    });

    it('accepts a saved enable of the master track', () => {
        expect(
            isDisableTrackSessionEntry({
                action: { type: 'disableTrack', payload: { trackId: 'master', disabled: false } },
                inverseAction: restoreDisabled('master', false, true),
                redoAction: restoreDisabled('master', true, false),
            })
        ).toBe(true);
    });

    it.each<[string, AppAction, AppAction | undefined]>([
        ['an inverse for another track', restoreDisabled('t2', true, false), redo],
        ['a redo for another track', inverse, restoreDisabled('t2', false, true)],
        ['an inverse expecting a state the action did not leave', restoreDisabled('t1', false, false), redo],
        ['a redo that does not write the action state', inverse, restoreDisabled('t1', false, false)],
        ['a redo that does not start where the inverse ends', inverse, restoreDisabled('t1', true, true)],
        ['an inverse of another action type', { type: 'hideTrack', payload: { trackId: 't1', hidden: false } }, redo],
        ['no redo', inverse, undefined],
    ])('refuses %s', (_name, badInverse, badRedo) => {
        expect(
            isDisableTrackSessionEntry({
                action: forward,
                inverseAction: badInverse,
                redoAction: badRedo,
            })
        ).toBe(false);
    });

    it('accepts the entry the handler describes for a track it cannot find outside a batch', () => {
        mocks.getTrackStoreState.mockReturnValueOnce(null);
        const description = handleDisableTrack.describe(forward);

        expect(description.inverseAction).toBeNull();
        expect(description.redoAction).toBeUndefined();
        expect(
            isDisableTrackSessionEntry({
                action: forward,
                inverseAction: description.inverseAction ?? null,
                redoAction: description.redoAction,
            })
        ).toBe(true);
    });

    it('refuses an entry with no inverse that still carries a redo', () => {
        expect(isDisableTrackSessionEntry({ action: forward, inverseAction: null, redoAction: redo })).toBe(false);
    });

    it('refuses an entry whose forward action is not a disable', () => {
        expect(
            isDisableTrackSessionEntry({
                action: { type: 'hideTrack', payload: { trackId: 't1', hidden: true } },
                inverseAction: inverse,
                redoAction: redo,
            })
        ).toBe(false);
    });
});
