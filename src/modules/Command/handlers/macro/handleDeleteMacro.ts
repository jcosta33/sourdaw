import { createHandler } from '#/utils/createHandler';

import { deleteMacro } from '../../useCases/macro/management/deleteMacro';

export const handleDeleteMacro = createHandler<'deleteMacro'>({
    execute: (action) => {
        deleteMacro(action.payload.macroId);
    },
    describe: () => ({ label: 'Delete Macro' }),
    // Not undoable: `describe` emits no `inverseAction`, and no `restoreMacro`/`addMacro`
    // action exists to reinstate a deleted macro. The undo engine leaves an inverse-less
    // entry on the stack and returns without undoing anything, so marking this undoable
    // would make Cmd+Z on "Delete Macro" a silent no-op that still consumes the keypress.
    // Until a restore action is modelled, leave this action out of the undo history
    // entirely.
    undoable: false,
});
