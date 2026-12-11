import { getStraightGrooveTemplateId } from '#/modules/MIDI/useCases';

import { publishAppliedYeastPreviewRevision, publishPendingYeastPreviewRevision } from '../stores/yeastPreviewRevision';
import { nonActiveYeastDeviceId, yeastStore, type YeastProcessorInfo } from '../stores/yeastStore';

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

function withParam(
    processors: readonly YeastProcessorInfo[],
    id: string,
    name: string,
    value: number
): YeastProcessorInfo[] {
    return processors.map((entry) =>
        entry.id === id ? { ...entry, params: { ...entry.params, [name]: value } } : entry
    );
}

type YeastParamWrite = { name: string; value: number };

/**
 * Write one processor parameter on `deviceId`'s rack (`null`: the active rack). Transient
 * previews, preview revisions and the groove-amount route serve the rack the panel shows, so
 * another device's rack takes committed plain parameters only.
 */
export async function setYeastProcessorParam(
    deviceId: string | null,
    id: string,
    { name, value }: YeastParamWrite,
    isTransient = false
): Promise<boolean> {
    const state = readYeastDeviceRack(deviceId);
    if (!state) {
        return false;
    }

    const processor = state.processors.find((entry) => entry.id === id);
    if (!processor) {
        return false;
    }
    if (processor.type === 'chordMemory' && (name === 'learn' || name === 'clear')) {
        return false;
    }
    if (nonActiveYeastDeviceId(deviceId) !== null) {
        if (isTransient || (processor.type === 'groove' && name === GROOVE_AMOUNT_PARAM)) {
            return false;
        }
        return commitYeastDeviceRack(deviceId, withParam(state.processors, id, name, value));
    }
    if (isTransient) {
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
    if (processor.type === 'groove' && name === GROOVE_AMOUNT_PARAM) {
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
    const revisionDetails = { processorId: id, parameterName: name, transient: false };
    const revision = publishPendingYeastPreviewRevision(revisionDetails);
    const grooveChanged = commitYeastDeviceRack(deviceId, withParam(state.processors, id, name, value));
    const currentState = yeastStore.value;
    if (!currentState) {
        return grooveChanged;
    }
    await applyYeastControlProjection(createYeastRuntimeProjection(currentState.processors));
    publishAppliedYeastPreviewRevision({ ...revisionDetails, revision });
    return grooveChanged;
}
