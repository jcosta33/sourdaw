import { createHandler } from '#/utils/createHandler';

import { deleteMacro } from '../../useCases/macro/management/deleteMacro';

export const handleDeleteMacro = createHandler<'deleteMacro'>({
    execute: (action) => {
        deleteMacro(action.payload.macroId);
    },
    describe: () => ({ label: 'Delete Macro' }),
    // Not undoable: `describe` emits no `inverseAction`, and no `restoreMacro`/`addMacro`
    // action exists to reinstate a deleted macro. An inverse-less entry is inert and the
    // undo engine drops it, so recording this action would make Cmd+Z skip it and undo
    // older history when present, or do nothing when none remains. Until a restore action
    // is modelled, leave this action out of the undo history entirely.
    undoable: false,
});
