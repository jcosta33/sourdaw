import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type executeUserAppAction as ExecuteUserAppAction } from '#/modules/Command/useCases';

import { setlistStore, type SetlistState } from '../../../stores/setlistStore';
import { toggleAutoAdvance } from '../toggleAutoAdvance';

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

describe('toggleAutoAdvance', () => {
    let executeUserAppAction: ReturnType<typeof vi.fn<typeof ExecuteUserAppAction>>;

    beforeEach(() => {
        Container.clear();
        executeUserAppAction = vi.fn<typeof ExecuteUserAppAction>(async () => undefined);
        injectDependencies(toggleAutoAdvance, { executeUserAppAction });
        setlistStore.set(emptySetlist({ autoAdvance: false }));
    });

    afterEach(() => {
        Container.clear();
    });

    it('dispatches setSetlist flipping autoAdvance to true and false', () => {
        toggleAutoAdvance();

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSetlist',
            payload: {
                label: 'Enable auto-advance',
                expected: { name: 'Test', items: [], autoAdvance: false, countInBars: 1 },
                replacement: { name: 'Test', items: [], autoAdvance: true, countInBars: 1 },
            },
        });

        executeUserAppAction.mockClear();
        setlistStore.set(emptySetlist({ autoAdvance: true }));
        toggleAutoAdvance();

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSetlist',
            payload: {
                label: 'Disable auto-advance',
                expected: { name: 'Test', items: [], autoAdvance: true, countInBars: 1 },
                replacement: { name: 'Test', items: [], autoAdvance: false, countInBars: 1 },
            },
        });
    });
});
