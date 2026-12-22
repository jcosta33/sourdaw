/**
 * Device fields a save writes with no undo entry. No gesture of the musician's authored
 * them, so an undo or redo neither compares them nor rolls them back.
 */
const SAVE_WRITTEN_DEVICE_FIELDS = ['externalStateChunk', 'externalPluginPortableId'] as const;

/**
 * `device` with its save-written fields taken from `source`, dropping each one `source`
 * lacks. An empty `source` therefore sets them all aside.
 */
export function withSaveWrittenDeviceFieldsFrom<TDevice extends object>(device: TDevice, source: object): TDevice {
    const next = { ...device };
    for (const field of SAVE_WRITTEN_DEVICE_FIELDS) {
        const value: unknown = Reflect.get(source, field);
        if (value === undefined) {
            Reflect.deleteProperty(next, field);
        } else {
            Reflect.set(next, field, value);
        }
    }
    return next;
}
