import { inject } from '#/infra/di/inject';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { setlistStore } from '../../stores/setlistStore';

import { snapshotSetlistDocument } from './snapshotSetlistDocument';

export const setCountIn = inject({ executeUserAppAction })(
    ({ executeUserAppAction }) =>
        function setCountIn(bars: number): void {
            const state = setlistStore.value;
            if (!state || state.countInBars === bars) {
                return;
            }

            const expected = snapshotSetlistDocument(state);
            const replacement = { ...expected, countInBars: bars };
            void executeUserAppAction({
                type: 'setSetlist',
                payload: { label: 'Set count-in bars', expected, replacement },
            });
        }
);
