import { BACTERIA_DEVICE_STATE_VERSION } from './BacteriaModAssignmentsState';

/** An absent chunk can be created. Other versions must remain opaque to this client. */
export function isSupportedBacteriaDeviceState(chunk: { version: number } | null | undefined): boolean {
    return chunk === null || chunk === undefined || chunk.version === BACTERIA_DEVICE_STATE_VERSION;
}
