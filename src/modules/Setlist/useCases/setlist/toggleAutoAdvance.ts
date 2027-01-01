import { inject } from '#/infra/di/inject';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { setlistStore } from '../../stores/setlistStore';

import { snapshotSetlistDocument } from './snapshotSetlistDocument';

export const toggleAutoAdvance = inject({ executeUserAppAction })(
    ({ executeUserAppAction }) =>
        function toggleAutoAdvance(): void {
            const state = setlistStore.value;
            if (!state) {
                return;
            }

            const next = !state.autoAdvance;
            const expected = snapshotSetlistDocument(state);
            const replacement = { ...expected, autoAdvance: next };
            void executeUserAppAction({
                type: 'setSetlist',
                payload: {
                    label: next ? 'Enable auto-advance' : 'Disable auto-advance',
                    expected,
                    replacement,
                },
            });
        }
);
