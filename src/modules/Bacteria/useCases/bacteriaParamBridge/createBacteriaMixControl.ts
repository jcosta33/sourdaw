import { createDeviceParameterControl } from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';

import { DEFAULT_PATCH } from '../../models/BacteriaPatch';

import { paramBatcher } from './helpers';

export function createBacteriaMixControl(deviceId: string, show: (value: number | undefined) => void) {
    return createDeviceParameterControl(
        deviceId,
        {
            deviceType: 'bacteria',
            id: 'mix',
            defaultValue: DEFAULT_PATCH.mix,
            captureRuntimeAuthority: captureDeviceParameterRuntimeWriteAuthority,
            failureMessage: 'Unable to change Bacteria Mix',
            cancelQueuedWrite: () => paramBatcher.cancel(`${deviceId}:mix`),
        },
        show
    );
}
