import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type executeUserAppAction as ExecuteUserAppAction } from '#/modules/Command/useCases';

import { setlistStore } from '../../../stores/setlistStore';
import { setCountIn } from '../setCountIn';

describe('setCountIn', () => {
    let executeUserAppAction: ReturnType<typeof vi.fn<typeof ExecuteUserAppAction>>;

    beforeEach(() => {
        Container.clear();
        executeUserAppAction = vi.fn<typeof ExecuteUserAppAction>(async () => undefined);
        injectDependencies(setCountIn, { executeUserAppAction });
        setlistStore.set({
            name: 'S',
            items: [],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });
    });

    afterEach(() => {
        Container.clear();
    });

    it('dispatches setSetlist with countInBars', () => {
        setCountIn(4);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setSetlist',
            payload: {
                label: 'Set count-in bars',
                expected: { name: 'S', items: [], autoAdvance: false, countInBars: 1 },
                replacement: { name: 'S', items: [], autoAdvance: false, countInBars: 4 },
            },
        });
    });

    it('does nothing when countInBars is unchanged', () => {
        setCountIn(1);

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});
