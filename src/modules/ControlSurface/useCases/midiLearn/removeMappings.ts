import { inject } from '#/infra/di/inject';
import { executeUserAppActionBatch } from '#/modules/Command/useCases';

/**
 * Remove one or more learned MIDI mappings by id.
 *
 * Multiple removals are dispatched as a single grouped atomic batch so
 * "Remove all" can be undone and redone as one history step.
 */
export const removeMappings = inject({ executeUserAppActionBatch })(
    ({ executeUserAppActionBatch }) =>
        function removeMappings(mappingIds: readonly string[]): void {
            const uniqueIds = [...new Set(mappingIds)];
            if (uniqueIds.length === 0) {
                return;
            }

            const actions = uniqueIds.map((mappingId) => ({
                type: 'removeMidiMapping' as const,
                payload: { mappingId },
            }));
            const options = uniqueIds.length > 1 ? { groupLabel: 'Remove MIDI mappings' } : undefined;
            void executeUserAppActionBatch(actions, options);
        }
);
