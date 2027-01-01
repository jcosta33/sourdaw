import { createHandler } from '#/utils/createHandler';

export const handleToggleNodeView = createHandler<'toggleNodeView'>({
    execute: () => {},
    describe: () => ({ label: 'Toggle Node-Based View' }),
    undoable: false,
});
