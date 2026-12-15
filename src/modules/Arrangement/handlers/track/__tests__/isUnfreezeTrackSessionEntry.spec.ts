import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { type FreezeStateSnapshot } from '../../../events/arrangementTrackSnapshots';
import { UNFROZEN_SNAPSHOT } from '../../../useCases/freezeBounce/freezeStateSnapshot';
import { isUnfreezeTrackSessionEntry } from '../isUnfreezeTrackSessionEntry';

const frozen: FreezeStateSnapshot = {
    frozen: true,
    frozenBufferId: 'freeze-1',
    freezeState: { status: 'frozen', freezeId: 'freeze-1', frozenBufferId: 'freeze-1' },
};
const forward: AppAction = { type: 'unfreezeTrack', payload: { trackId: 't1' } };
const inverse: AppAction = {
    type: 'restoreFreezeState',
    payload: { trackId: 't1', expected: UNFROZEN_SNAPSHOT, replacement: frozen },
};
const redo: AppAction = {
    type: 'restoreFreezeState',
    payload: { trackId: 't1', expected: frozen, replacement: UNFROZEN_SNAPSHOT },
};

describe('isUnfreezeTrackSessionEntry', () => {
    it('accepts the entry the handler describes', () => {
        expect(isUnfreezeTrackSessionEntry({ action: forward, inverseAction: inverse, redoAction: redo })).toBe(true);
    });

    it.each([
        [
            'an inverse for another track',
            { ...inverse, payload: { trackId: 't2', expected: UNFROZEN_SNAPSHOT, replacement: frozen } },
            redo,
        ],
        [
            'an inverse expecting a state the unfreeze did not leave',
            { ...inverse, payload: { trackId: 't1', expected: frozen, replacement: frozen } },
            redo,
        ],
        [
            'a redo that does not write the unfrozen state',
            inverse,
            { ...redo, payload: { trackId: 't1', expected: frozen, replacement: frozen } },
        ],
        [
            'a redo that does not start where the inverse ends',
            inverse,
            {
                ...redo,
                payload: {
                    trackId: 't1',
                    expected: { ...frozen, frozenBufferId: 'freeze-2' },
                    replacement: UNFROZEN_SNAPSHOT,
                },
            },
        ],
        ['an inverse of another action type', { type: 'hideTrack', payload: { trackId: 't1', hidden: false } }, redo],
        ['no redo', inverse, undefined],
    ] as const)('refuses %s', (_name, badInverse, badRedo) => {
        expect(isUnfreezeTrackSessionEntry({ action: forward, inverseAction: badInverse, redoAction: badRedo })).toBe(
            false
        );
    });

    it('accepts an entry with no inverse and no redo', () => {
        expect(isUnfreezeTrackSessionEntry({ action: forward, inverseAction: null })).toBe(true);
    });

    it('refuses an entry with no inverse that still carries a redo', () => {
        expect(isUnfreezeTrackSessionEntry({ action: forward, inverseAction: null, redoAction: redo })).toBe(false);
    });

    it('refuses an entry whose forward action is not an unfreeze', () => {
        expect(
            isUnfreezeTrackSessionEntry({
                action: { type: 'hideTrack', payload: { trackId: 't1', hidden: true } },
                inverseAction: inverse,
                redoAction: redo,
            })
        ).toBe(false);
    });
});
