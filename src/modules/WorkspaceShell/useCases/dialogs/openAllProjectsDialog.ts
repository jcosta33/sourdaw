import { inject } from '#/infra/di/inject';

import { WorkspaceEventBus } from '../workspaceEventBus';

export const openAllProjectsDialog = inject({ eventBus: WorkspaceEventBus })(
    ({ eventBus }) =>
        function openAllProjectsDialog(): void {
            void eventBus.emit('dialog.openAllProjects', undefined);
        }
);
