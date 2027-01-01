import { inject } from '#/infra/di/inject';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { setlistStore } from '../../stores/setlistStore';

import { snapshotSetlistDocument } from './snapshotSetlistDocument';

export const renameSetlist = inject({ executeUserAppAction })(
    ({ executeUserAppAction }) =>
        function renameSetlist(name: string): void {
            const state = setlistStore.value;
            if (!state || state.name === name) {
                return;
            }

            const expected = snapshotSetlistDocument(state);
            const replacement = { ...expected, name };
            void executeUserAppAction({
                type: 'setSetlist',
                payload: { label: `Rename setlist: ${name}`, expected, replacement },
            });
        }
);
