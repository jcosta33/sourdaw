import { createDeviceParameterControl } from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';

import { paramBatcher } from './helpers';

export type GrinderKnobParameter = {
    id: string;
    defaultValue: number;
    name: string;
};

export function createGrinderParameterControl(
    deviceId: string,
    { id, defaultValue, name }: GrinderKnobParameter,
    show: (value: number | undefined) => void
) {
    return createDeviceParameterControl(
        deviceId,
        {
            deviceType: 'grinder',
            id,
            defaultValue,
            captureRuntimeAuthority: captureDeviceParameterRuntimeWriteAuthority,
            failureMessage: `Unable to change Grinder ${name}`,
            cancelQueuedWrite: () => paramBatcher.cancel(`${deviceId}:${id}`),
        },
        show
    );
}
