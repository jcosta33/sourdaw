import { inject } from '#/infra/di/inject';

import { WorkspaceEventBus } from '../../workspaceEventBus';

export const showBottomDockEditor = inject({ eventBus: WorkspaceEventBus })(
    ({ eventBus }) =>
        function showBottomDockEditor(): void {
            void eventBus.emit('bottomDock.showEditor', undefined);
        }
);
