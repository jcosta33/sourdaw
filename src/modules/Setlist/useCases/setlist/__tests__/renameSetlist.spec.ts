import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type executeUserAppAction as ExecuteUserAppAction } from '#/modules/Command/useCases';

import { setlistStore, type SetlistState } from '../../../stores/setlistStore';
import { renameSetlist } from '../renameSetlist';

function emptySetlist(overrides: Partial<SetlistState> = {}): SetlistState {
    return {
        name: 'Test',
        items: [],
        currentIndex: 0,
        autoAdvance: false,
        countInBars: 1,
        ...overrides,
    };
}

describe('renameSetlist', () => {
    let executeUserAppAction: ReturnType<typeof vi.fn<typeof ExecuteUserAppAction>>;

    beforeEach(() => {
        Container.clear();
        executeUserAppAction = vi.fn<typeof ExecuteUserAppAction>(async () => undefined);
        injectDependencies(renameSetlist, { executeUserAppAction });
        setlistStore.set(emptySetlist());
    });

    afterEach(() => {
        Container.clear();
    });

    it('dispatches setSetlist with the updated name', () => {
        renameSetlist('Foo');

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSetlist',
            payload: {
                label: 'Rename setlist: Foo',
                expected: { name: 'Test', items: [], autoAdvance: false, countInBars: 1 },
                replacement: { name: 'Foo', items: [], autoAdvance: false, countInBars: 1 },
            },
        });
    });

    it('does nothing when the name is unchanged', () => {
        renameSetlist('Test');

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});
