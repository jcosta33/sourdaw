import { createHandler } from '#/utils/createHandler';

import { changeLoopHistory } from '../../useCases/loopStation/changeLoopHistory';
import { toggleRecord } from '../../useCases/loopStation/toggleRecord';

export const handleToggleLoopRecord = createHandler<'toggleLoopRecord'>({
    execute: async (action) => {
        if (action.payload.direction !== undefined) {
            await changeLoopHistory(action.payload.slotId, action.payload.direction);
            return;
        }
        toggleRecord(action.payload.slotId, action.payload.feedback);
    },
    describe: () => ({ label: 'Toggle Loop Record' }),
    undoable: false,
});
