import { getStraightGrooveTemplateId } from '#/modules/MIDI/useCases';

import { publishAppliedYeastPreviewRevision, publishPendingYeastPreviewRevision } from '../stores/yeastPreviewRevision';
import { nonActiveYeastDeviceId, yeastStore, type YeastProcessorInfo, type YeastState } from '../stores/yeastStore';

import { applyYeastControlProjection } from './applyYeastControlProjection';
import { commitYeastDeviceRack } from './commitYeastDeviceRack';
import { createYeastRuntimeProjection } from './createYeastRuntimeProjection';
import { getYeastGrooveAssignment } from './getYeastGrooveAssignment';
import { readYeastDeviceRack } from './readYeastDeviceRack';
import { setYeastGrooveTemplate } from './setYeastGrooveTemplate';

/**
 * The one groove-processor parameter that is NOT a plain param write: it is the
 * groove assignment's amount and belongs to `assignGrooveTemplate` (already
 * undoable). `setYeastProcessorParam`'s committed path routes it to
 * `setYeastGrooveTemplate`, and the `setYeastProcessorParam` action handler
 * refuses it so a gesture can never record twice.
 */
export const GROOVE_AMOUNT_PARAM = 'amount';

function createPreviewYeastProcessorProjection(id: string, name: string, value: number) {
    const state = yeastStore.value;
    if (!state) {
        return null;
    }

    const processors = state.processors.map((entry) => {
        if (entry.id !== id) {
            return entry;
        }
        return { ...entry, params: { ...entry.params, [name]: value } };
    });
    const projection = createYeastRuntimeProjection(processors);
    if (name !== GROOVE_AMOUNT_PARAM) {
        return projection;
    }

    const clampedAmount = Math.max(0, Math.min(1, value));
    return projection.map((entry) => {
        if (entry.id !== id || entry.type !== 'groove') {
            return entry;
        }
        return { ...entry, params: { ...entry.params, groove_amount: clampedAmount } };
    });
}

type YeastParamWrite = { name: string; value: number; deleteParameter?: boolean };

function withParam(
    processors: readonly YeastProcessorInfo[],
    id: string,
    write: YeastParamWrite
): YeastProcessorInfo[] {
    return processors.map((entry) => {
        if (entry.id !== id) {
            return entry;
        }
        if (write.deleteParameter) {
            const { [write.name]: _deleted, ...params } = entry.params ?? {};
            return { ...entry, params };
        }
        return { ...entry, params: { ...entry.params, [write.name]: write.value } };
    });
}

/** Chord Memory's learn and clear are commands to the running processor, never stored parameters. */
export const CHORD_MEMORY_COMMAND_PARAMS: ReadonlySet<string> = new Set(['learn', 'clear']);

function isChordMemoryCommand(processor: YeastProcessorInfo, name: string): boolean {
    return processor.type === 'chordMemory' && CHORD_MEMORY_COMMAND_PARAMS.has(name);
}

function isGrooveAmount(processor: YeastProcessorInfo, name: string): boolean {
    return processor.type === 'groove' && name === GROOVE_AMOUNT_PARAM;
}

/** Plays a mid-gesture value through the active rack's runtime without writing project truth. */
async function previewActiveParam(id: string, { name, value }: YeastParamWrite): Promise<false> {
    const projection = createPreviewYeastProcessorProjection(id, name, value);
    if (!projection) {
        return false;
    }
    const revisionDetails = { processorId: id, parameterName: name, transient: true };
    const revision = publishPendingYeastPreviewRevision(revisionDetails);
    await applyYeastControlProjection(projection);
    publishAppliedYeastPreviewRevision({ ...revisionDetails, revision });
    return false;
}

/** The groove amount is the groove assignment's, so it commits through `setYeastGrooveTemplate`. */
async function commitActiveGrooveAmount(id: string, { name, value }: YeastParamWrite): Promise<false> {
    const assignment = getYeastGrooveAssignment(id);
    const clampedAmount = Math.max(0, Math.min(1, value));
    const revisionDetails = { processorId: id, parameterName: name, transient: false };
    const revision = publishPendingYeastPreviewRevision(revisionDetails);
    await setYeastGrooveTemplate(id, assignment?.templateId ?? getStraightGrooveTemplateId(), clampedAmount);
    const currentState = yeastStore.value;
    if (!currentState) {
        return false;
    }
    await applyYeastControlProjection(createYeastRuntimeProjection(currentState.processors));
    publishAppliedYeastPreviewRevision({ ...revisionDetails, revision });
    return false;
}

async function commitActiveParam(
    state: YeastState,
    id: string,
    write: YeastParamWrite,
    options?: { readonly deferRuntime?: boolean }
): Promise<boolean> {
    if (options?.deferRuntime) {
        return commitYeastDeviceRack(null, withParam(state.processors, id, write), options);
    }
    const revisionDetails = { processorId: id, parameterName: write.name, transient: false };
    const revision = publishPendingYeastPreviewRevision(revisionDetails);
    const grooveChanged = commitYeastDeviceRack(null, withParam(state.processors, id, write));
    const currentState = yeastStore.value;
    if (!currentState) {
        return grooveChanged;
    }
    await applyYeastControlProjection(createYeastRuntimeProjection(currentState.processors));
    publishAppliedYeastPreviewRevision({ ...revisionDetails, revision });
    return grooveChanged;
}

type YeastParamWriteOptions = {
    readonly isTransient?: boolean;
    readonly deferRuntime?: boolean;
};

function resolveParamWriteOptions(transientOrOptions: boolean | YeastParamWriteOptions): YeastParamWriteOptions {
    if (typeof transientOrOptions === 'boolean') {
        return { isTransient: transientOrOptions };
    }
    return transientOrOptions;
}

function writeActiveParam(
    state: YeastState,
    processor: YeastProcessorInfo,
    write: YeastParamWrite,
    options: YeastParamWriteOptions
): Promise<boolean> {
    if (options.isTransient) {
        if (options.deferRuntime) {
            return Promise.resolve(false);
        }
        return previewActiveParam(processor.id, write);
    }
    if (isGrooveAmount(processor, write.name)) {
        if (options.deferRuntime) {
            return Promise.resolve(false);
        }
        return commitActiveGrooveAmount(processor.id, write);
    }
    return commitActiveParam(state, processor.id, write, options);
}

/**
 * Write one processor parameter on `deviceId`'s rack (`null`: the active rack). Transient
 * previews, preview revisions and the groove-amount route serve the rack the panel shows, so
 * another device's rack takes committed plain parameters only.
 */
export async function setYeastProcessorParam(
    deviceId: string | null,
    id: string,
    write: YeastParamWrite,
    transientOrOptions: boolean | YeastParamWriteOptions = false
): Promise<boolean> {
    const options = resolveParamWriteOptions(transientOrOptions);
    const state = readYeastDeviceRack(deviceId);
    const processor = state?.processors.find((entry) => entry.id === id);
    if (!state || !processor || isChordMemoryCommand(processor, write.name)) {
        return false;
    }
    const otherDeviceId = nonActiveYeastDeviceId(deviceId);
    if (otherDeviceId !== null) {
        if (options.isTransient || isGrooveAmount(processor, write.name)) {
            return false;
        }
        return commitYeastDeviceRack(otherDeviceId, withParam(state.processors, id, write));
    }
    return writeActiveParam(state, processor, write, options);
}
