import { inject } from '#/infra/di/inject';

import { WorkspaceEventBus } from '../../workspaceEventBus';

export const showBottomDockAgent = inject({ eventBus: WorkspaceEventBus })(
    ({ eventBus }) =>
        function showBottomDockAgent(): void {
            void eventBus.emit('bottomDock.showAgent', undefined);
        }
);
