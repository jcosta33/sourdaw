import { inject } from '#/infra/di/inject';
import { executeUserAppAction } from '#/modules/Command/useCases';

/**
 * Remove one learned MIDI mapping by id.
 *
 * Dispatches `removeMidiMapping` through `executeUserAppAction`: a mapping
 * references project entities (`trackId`/`deviceId`/`paramId`), so removing
 * one is a project-truth edit like removing any other track/device binding —
 * transacted and undoable. The handler owns the mutation, including the
 * "mapping doesn't exist" no-op check.
 */
export const removeMapping = inject({ executeUserAppAction })(
    ({ executeUserAppAction }) =>
        function removeMapping(mappingId: string): void {
            void executeUserAppAction({ type: 'removeMidiMapping', payload: { mappingId } });
        }
);
