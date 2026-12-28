import { readYeastRack, writeYeastRackForDevice } from '../stores/yeastStore';

/**
 * Gives `targetDeviceId` its own copy of the rack `sourceDeviceId` holds: every processor with its
 * parameters, bypass and name, under a fresh processor id so the two racks never share an entity.
 * A rack lives in the document slot keyed by device id, so a device copied under a new id starts
 * with none. Runs inside the copying action's transaction. Returns the rollback that empties the copy.
 */
export function copyYeastRack(sourceDeviceId: string, targetDeviceId: string): () => void {
    const processors = readYeastRack(sourceDeviceId).processors.map((processor) => ({
        ...structuredClone(processor),
        id: `${processor.type}-${crypto.randomUUID()}`,
    }));
    if (processors.length === 0) {
        return () => undefined;
    }
    writeYeastRackForDevice(targetDeviceId, processors);
    return () => writeYeastRackForDevice(targetDeviceId, []);
}
