import { inject } from '#/infra/di/inject';

import { WorkspaceEventBus } from '../../workspaceEventBus';

export const onShowBottomDockAgent = inject({ eventBus: WorkspaceEventBus })(
    ({ eventBus }) =>
        function onShowBottomDockAgent(handler: () => void): () => void {
            return eventBus.on('bottomDock.showAgent', handler);
        }
);
