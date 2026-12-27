import { inject } from '#/infra/di/inject';

import { WorkspaceEventBus } from '../workspaceEventBus';

export const onDialogOpenAllProjects = inject({ eventBus: WorkspaceEventBus })(
    ({ eventBus }) =>
        function onDialogOpenAllProjects(handler: () => void): () => void {
            return eventBus.on('dialog.openAllProjects', handler);
        }
);
