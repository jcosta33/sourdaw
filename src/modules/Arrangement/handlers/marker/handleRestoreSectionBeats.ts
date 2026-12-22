import { createHandler } from '#/utils/createHandler';

import { restoreSectionBeats } from '../../useCases/marker/sectionOperations/restoreSectionBeats';

/**
 * Guarded inverse of `reorderSection` and `resizeSection`: restores each named
 * section's exact prior beat span. Emitted only by those handlers' `describe()`,
 * never invoked directly.
 */
export const handleRestoreSectionBeats = createHandler<'restoreSectionBeats'>({
    execute: (action) => {
        restoreSectionBeats(action.payload.sections);
        return { status: 'written' };
    },
    describe: () => ({ label: 'Restore section beats' }),
    undoable: false,
});
