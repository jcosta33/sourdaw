import { inject } from '#/infra/di/inject';

import { WorkspaceEventBus } from '../../workspaceEventBus';

export const showDevicePanel = inject({ eventBus: WorkspaceEventBus })(
    ({ eventBus }) =>
        function showDevicePanel(deviceType: string, deviceId: string | null): void {
            void eventBus.emit('panel.showDevice', { deviceType, deviceId });
        }
);
