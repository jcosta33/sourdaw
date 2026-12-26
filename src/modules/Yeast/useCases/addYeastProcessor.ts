import { PROCESSOR_TYPES, type ProcessorType } from '../models/ProcessorCatalog';
import { createInitialYeastProcessorParams } from '../models/YeastProcessorInitialParams';

import { commitYeastDeviceRack } from './commitYeastDeviceRack';
import { readYeastDeviceRack } from './readYeastDeviceRack';

type YeastProcessorIdentity = {
    processorId?: string;
    name?: string;
    recordedInitialParams?: Readonly<Record<string, number>>;
    deferRuntime?: boolean;
};

/**
 * Append one processor to `deviceId`'s rack (`null`: the active rack).
 *
 * `processorId` is application-owned: the dispatching surface mints it before
 * the action carries it, so undo/redo replay is deterministic (#2111). The
 * fallback mints here for direct use-case callers that have no replay identity.
 * `name` overrides the catalog display name when provided; the guarded add
 * action always supplies it, so the write lands exactly the name the add's
 * remove-inverse guards (#2111).
 */
export function addYeastProcessor(
    deviceId: string | null,
    type: ProcessorType,
    {
        processorId = `${type}-${crypto.randomUUID()}`,
        name,
        recordedInitialParams,
        deferRuntime,
    }: YeastProcessorIdentity = {}
): boolean {
    const state = readYeastDeviceRack(deviceId);
    if (!state) {
        return false;
    }

    const id = processorId;
    const catalogEntry = PROCESSOR_TYPES.find((entry) => entry.type === type);
    const resolvedName = name ?? catalogEntry?.name ?? type;
    let params: Record<string, number>;
    if (recordedInitialParams) {
        params = structuredClone(recordedInitialParams);
    } else {
        params = createInitialYeastProcessorParams(type);
    }
    const nextProcessors = [...state.processors, { id, type, name: resolvedName, bypassed: false, params }];
    if (deferRuntime) {
        return commitYeastDeviceRack(deviceId, nextProcessors, { deferRuntime: true });
    }
    return commitYeastDeviceRack(deviceId, nextProcessors);
}
