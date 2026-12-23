import { type ArpStep, withArpPatternParams } from '../models/ArpPattern';
import { publishAppliedYeastPreviewRevision, publishPendingYeastPreviewRevision } from '../stores/yeastPreviewRevision';
import { nonActiveYeastDeviceId, yeastStore } from '../stores/yeastStore';

import { applyYeastControlProjection } from './applyYeastControlProjection';
import { commitYeastDeviceRack } from './commitYeastDeviceRack';
import { createYeastRuntimeProjection } from './createYeastRuntimeProjection';
import { readYeastDeviceRack } from './readYeastDeviceRack';

/**
 * Commit an arpeggiator's custom step pattern on `deviceId`'s rack (`null`: the active rack).
 *
 * The pattern is stored as the `pattern_`-prefixed subset of the processor's
 * numeric params (see `models/ArpPattern`), so it rides the same single write
 * path as every other Yeast param: `commitYeastProjection` persists and
 * replicates it through the store's Automerge document, and the runtime
 * projection carries it to the Worker's `Arpeggiator.setPattern`.
 *
 * There is no transient variant. A step edit is a discrete gesture (a click on
 * a cell), not a drag, so nothing here needs the preview-only projection path
 * that `setYeastProcessorParam` uses for continuous knob motion.
 */
export async function setYeastArpPattern(
    deviceId: string | null,
    id: string,
    steps: readonly ArpStep[],
    options?: { readonly deferRuntime?: boolean }
): Promise<boolean> {
    const state = readYeastDeviceRack(deviceId);
    if (!state) {
        return false;
    }

    const processor = state.processors.find((entry) => entry.id === id);
    if (!processor || processor.type !== 'arpeggiator') {
        return false;
    }

    const processors = state.processors.map((entry) =>
        entry.id === id ? { ...entry, params: withArpPatternParams(entry.params, steps) } : entry
    );
    // Preview revisions and the runtime push belong to the rack the panel shows.
    if (nonActiveYeastDeviceId(deviceId) !== null) {
        return commitYeastDeviceRack(deviceId, processors);
    }
    if (options?.deferRuntime) {
        return commitYeastDeviceRack(deviceId, processors, options);
    }
    const revisionDetails = { processorId: id, parameterName: 'pattern', transient: false };
    const revision = publishPendingYeastPreviewRevision(revisionDetails);
    const grooveChanged = commitYeastDeviceRack(deviceId, processors);
    const currentState = yeastStore.value;
    if (!currentState) {
        return grooveChanged;
    }
    await applyYeastControlProjection(createYeastRuntimeProjection(currentState.processors));
    publishAppliedYeastPreviewRevision({ ...revisionDetails, revision });
    return grooveChanged;
}
