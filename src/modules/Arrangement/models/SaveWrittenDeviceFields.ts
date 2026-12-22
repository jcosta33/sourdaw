import { type Track } from './Track';

/**
 * Device fields a save writes with no undo entry. No gesture of the musician's authored
 * them, so an undo or redo neither compares them nor rolls them back.
 */
const SAVE_WRITTEN_DEVICE_FIELDS = ['externalStateChunk', 'externalPluginPortableId'] as const;

/**
 * `device` with its save-written fields taken from `source`, dropping each one `source`
 * lacks. An empty `source` therefore sets them all aside. The fields taken come out in
 * list order, whichever of them `device` already held.
 */
export function withSaveWrittenDeviceFieldsFrom<TDevice extends object>(device: TDevice, source: object): TDevice {
    const next = structuredClone(device);
    for (const field of SAVE_WRITTEN_DEVICE_FIELDS) {
        Reflect.deleteProperty(next, field);
    }
    for (const field of SAVE_WRITTEN_DEVICE_FIELDS) {
        const value: unknown = Reflect.get(source, field);
        if (value !== undefined) {
            Reflect.set(next, field, value);
        }
    }
    return next;
}

/** The tracks a restore writes: the snapshot's, keeping each live device's save-written fields. */
export function keepLiveSaveWrittenFields(restored: readonly Track[], live: readonly Track[]): Track[] {
    const liveDevices = new Map(live.flatMap((track) => track.devices).map((device) => [device.id, device]));
    return restored.map((track) => ({
        ...track,
        devices: track.devices.map((device) => {
            const liveDevice = liveDevices.get(device.id);
            return liveDevice === undefined ? device : withSaveWrittenDeviceFieldsFrom(device, liveDevice);
        }),
    }));
}
