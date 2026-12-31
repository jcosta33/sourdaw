import { createDeviceParameterControl } from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';

import { paramBatcher } from './helpers';

type BacteriaKnobParameter = {
    /** The saved id: `band{index}_{key}`, or a key of the whole device. */
    id: string;
    defaultValue: number;
    /** Named in the message when a change cannot be made. */
    name: string;
};

export function createBacteriaParameterControl(
    deviceId: string,
    { id, defaultValue, name }: BacteriaKnobParameter,
    show: (value: number | undefined) => void
) {
    return createDeviceParameterControl(
        deviceId,
        {
            deviceType: 'bacteria',
            id,
            defaultValue,
            captureRuntimeAuthority: captureDeviceParameterRuntimeWriteAuthority,
            failureMessage: `Unable to change Bacteria ${name}`,
            cancelQueuedWrite: () => paramBatcher.cancel(`${deviceId}:${id}`),
        },
        show
    );
}
