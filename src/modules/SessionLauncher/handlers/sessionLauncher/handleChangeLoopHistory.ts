import { createHandler } from '#/utils/createHandler';

import { changeLoopHistory } from '../../useCases/loopStation/undoLastLayer';

export const handleChangeLoopHistory = createHandler<'changeLoopHistory'>({
    execute: (action) => changeLoopHistory(action.payload.slotId, action.payload.direction),
    describe: () => ({ label: 'Change Loop History' }),
    undoable: false,
});
