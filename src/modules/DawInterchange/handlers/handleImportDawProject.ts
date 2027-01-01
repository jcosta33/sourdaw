import { createHandler } from '#/utils/createHandler';

import { pickAndImportDawProject } from '../useCases/pickAndImportDawProject';

export const handleImportDawProject = createHandler<'importDawProject'>({
    execute: async () => {
        await pickAndImportDawProject();
    },
    describe: () => ({ label: 'Import DAWproject' }),
    historyNavigationWait: 'none',
    undoable: false,
});
