import { type DeviceStateChunk } from './Track';

/**
 * The subset of `deviceState.data` a captured patch owns. Other data keys
 * belong to parallel writers and neither validate nor get overwritten.
 */
export type DevicePatchStateFieldScope = readonly string[];

/** Only this chunk and these explicit numeric leaves belong to a patch write. */
export type DevicePatchState = {
    deviceState: DeviceStateChunk | null;
    parameterValues: Record<string, number | null>;
};
