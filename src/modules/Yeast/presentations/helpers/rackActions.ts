import { executeUserAppAction } from '#/modules/Command/useCases';

import { PROCESSOR_TYPES, type ProcessorType } from '../../models/ProcessorCatalog';
import { namingYeastDevice } from '../../models/YeastDeviceAddress';
import { getActiveYeastDeviceId, type YeastProcessorInfo } from '../../stores/yeastStore';
import { readYeastDeviceRack } from '../../useCases/readYeastDeviceRack';

/**
 * Discrete rack gestures — bypass, remove, reorder, add — bound to their
 * guarded, undoable actions. Each gesture names the device whose rack is on
 * screen when it happens, and every guard reads that rack LIVE at dispatch time
 * rather than the rendered prop, so a peer edit that landed since the last
 * render is still what the guard locks against (the strip reads `trackStore`
 * inside `commitGain` for the same reason). Conflicts surface as user
 * warnings, never throws.
 */

function findLiveProcessor(deviceId: string | null, processorId: string): YeastProcessorInfo | undefined {
    return readYeastDeviceRack(deviceId)?.processors.find((candidate) => candidate.id === processorId);
}

function catalogName(type: ProcessorType): string {
    return PROCESSOR_TYPES.find((entry) => entry.type === type)?.name ?? type;
}

export function dispatchSetYeastProcessorBypass(processorId: string): void {
    const deviceId = getActiveYeastDeviceId();
    const processor = findLiveProcessor(deviceId, processorId);
    if (!processor) {
        return;
    }
    void executeUserAppAction({
        type: 'setYeastProcessorBypass',
        payload: namingYeastDevice(
            {
                processorId: processor.id,
                bypassed: !processor.bypassed,
                expectedBypassed: processor.bypassed,
            },
            deviceId
        ),
    });
}

export function dispatchRemoveYeastProcessor(processorId: string): void {
    const deviceId = getActiveYeastDeviceId();
    const state = readYeastDeviceRack(deviceId);
    const processor = state?.processors.find((candidate) => candidate.id === processorId);
    if (!state || !processor) {
        return;
    }
    void executeUserAppAction({
        type: 'removeYeastProcessor',
        payload: namingYeastDevice(
            {
                processorId: processor.id,
                expectedProcessor: processor,
                expectedIndex: state.processors.indexOf(processor),
            },
            deviceId
        ),
    });
}

export function dispatchReorderYeastProcessor(processorId: string, toIndex: number): void {
    const deviceId = getActiveYeastDeviceId();
    const state = readYeastDeviceRack(deviceId);
    if (!state) {
        return;
    }
    void executeUserAppAction({
        type: 'reorderYeastProcessor',
        payload: namingYeastDevice(
            {
                processorId,
                toIndex,
                expectedOrder: state.processors.map((candidate) => candidate.id),
            },
            deviceId
        ),
    });
}

export function dispatchAddYeastProcessor(type: ProcessorType): void {
    // The id is minted here, at the call site, so the action carries one
    // deterministic replay identity instead of the use case minting per run.
    void executeUserAppAction({
        type: 'addYeastProcessor',
        payload: namingYeastDevice(
            {
                processorId: `${type}-${crypto.randomUUID()}`,
                type,
                name: catalogName(type),
            },
            getActiveYeastDeviceId()
        ),
    });
}
