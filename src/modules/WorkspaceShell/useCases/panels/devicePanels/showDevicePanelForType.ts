import { inject } from '#/infra/di/inject';

import { type ShowDevicePanelGenericPayload } from '../../../events/WorkspaceEvents';
import { devicePanelKindOf } from '../../../models/DevicePanelByDeviceType';
import { WorkspaceEventBus } from '../../workspaceEventBus';

/**
 * Generic dispatch — for cases where the panel event is determined at runtime by device type.
 *
 * Emits the single `panel.showDevice` event, carrying the device type, for every
 * device type that owns a panel; unknown types emit nothing.
 */
export const showDevicePanelForType = inject({ eventBus: WorkspaceEventBus })(
    ({ eventBus }) =>
        function showDevicePanelForType(
            deviceType: string,
            deviceId: string,
            openingPointer?: ShowDevicePanelGenericPayload['openingPointer']
        ): void {
            if (devicePanelKindOf(deviceType) === null) {
                return;
            }

            const payload = openingPointer ? { deviceType, deviceId, openingPointer } : { deviceType, deviceId };
            void eventBus.emit('panel.showDevice', payload);
        }
);
