import { inject } from '#/infra/di/inject';

import { WorkspaceEventBus } from '../../workspaceEventBus';

export const onShowBottomDockEditor = inject({ eventBus: WorkspaceEventBus })(
    ({ eventBus }) =>
        function onShowBottomDockEditor(handler: () => void): () => void {
            return eventBus.on('bottomDock.showEditor', handler);
        }
);
