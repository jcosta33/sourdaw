import { type Track } from '#/modules/Arrangement/stores';

import { resolveLatentBuiltinDeviceType } from '../../../models/LatentBuiltinDevices';

import { type LatencyCompensationInput } from './LatencyCompensationInput';

type CapturedDevice = Pick<Track['devices'][number], 'id' | 'type'>;

/**
 * One device's figure from a render's compensation input. A latent built-in's
 * figure exists only once the render resolved it from the device's own
 * parameters, so a missing one is a read that came too early, and it refuses
 * rather than compensate the device as if it delayed nothing.
 */
export function readCapturedDeviceLatencyMs(input: LatencyCompensationInput, device: CapturedDevice): number {
    const figure = input.deviceLatencyMs.get(device.id);
    if (figure !== undefined) {
        return figure;
    }
    if (resolveLatentBuiltinDeviceType(device.type) !== null) {
        throw new Error(
            `Offline render read the latency of device "${device.id}" (${device.type}) before resolving it`
        );
    }
    return 0;
}
