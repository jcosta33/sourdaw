import { resolveCapturedInsertionIndex } from '#/utils/resolveCapturedInsertionIndex';

import { type Modulator, type ModulatorMapping } from '../../models/Modulator';
import { modulationStore } from '../../stores/modulationStore';

type RestorableModulator = {
    readonly id: string;
    readonly name: string;
    readonly trackId: string;
    readonly enabled: boolean;
    readonly mappings: readonly RestorableMapping[];
    readonly kind: Modulator['kind'];
    readonly config:
        | {
              readonly kind: 'lfo';
              readonly waveform: 'sine' | 'square' | 'saw' | 'triangle' | 'random';
              readonly rate: number;
              readonly sync: boolean;
              readonly phase: number;
              readonly depth: number;
          }
        | {
              readonly kind: 'envelope';
              readonly attack: number;
              readonly decay: number;
              readonly sustain: number;
              readonly release: number;
              readonly triggerMode: 'midi' | 'audio' | 'sync';
          }
        | {
              readonly kind: 'step';
              readonly steps: readonly number[];
              readonly rate: number;
              readonly smooth: number;
          };
};

type RestorableMapping = Readonly<ModulatorMapping>;

type MappingTarget = Pick<RestorableMapping, 'targetTrackId' | 'targetDeviceId' | 'targetParamId'>;

type IncomingMapping = {
    readonly modulatorId: string;
    readonly mapping: RestorableMapping;
    readonly targetOrder?: readonly MappingTarget[];
};

type RestoreTrackModulationReferencesInput = {
    readonly ownedModulators: readonly RestorableModulator[];
    readonly incomingMappings: readonly IncomingMapping[];
    readonly capturedModulatorOrder?: readonly string[];
};

function copyMapping(mapping: RestorableMapping): ModulatorMapping {
    return {
        targetTrackId: mapping.targetTrackId,
        targetDeviceId: mapping.targetDeviceId,
        targetParamId: mapping.targetParamId,
        amount: mapping.amount,
    };
}

function copyModulator(modulator: RestorableModulator): Modulator {
    return {
        id: modulator.id,
        name: modulator.name,
        trackId: modulator.trackId,
        kind: modulator.kind,
        config: copyConfig(modulator.config),
        mappings: modulator.mappings.map(copyMapping),
        enabled: modulator.enabled,
    };
}

function copyConfig(config: RestorableModulator['config']): Modulator['config'] {
    if (config.kind === 'lfo') {
        return { ...config };
    }
    if (config.kind === 'envelope') {
        return { ...config };
    }
    return { ...config, steps: [...config.steps] };
}

function sameMapping(left: ModulatorMapping, right: RestorableMapping): boolean {
    return (
        left.targetTrackId === right.targetTrackId &&
        left.targetDeviceId === right.targetDeviceId &&
        left.targetParamId === right.targetParamId
    );
}

function mappingTargetKey({ targetTrackId, targetDeviceId, targetParamId }: MappingTarget): string {
    return JSON.stringify([targetTrackId, targetDeviceId, targetParamId]);
}

function insertMapping(
    mappings: readonly ModulatorMapping[],
    mapping: RestorableMapping,
    targetOrder: readonly MappingTarget[] | undefined
): ModulatorMapping[] {
    const index = resolveCapturedInsertionIndex(
        mappings.map(mappingTargetKey),
        mappingTargetKey(mapping),
        targetOrder?.map(mappingTargetKey)
    );
    return mappings.toSpliced(index, 0, copyMapping(mapping));
}

export function restoreTrackModulationReferences({
    ownedModulators,
    incomingMappings,
    capturedModulatorOrder,
}: RestoreTrackModulationReferencesInput): void {
    const state = modulationStore.value;
    if (!state) {
        return;
    }

    const restored = [...state.modulators];
    let changed = false;
    for (const modulator of ownedModulators) {
        if (!restored.some(({ id }) => id === modulator.id)) {
            const modulatorIds = restored.map(({ id }) => id);
            const index = resolveCapturedInsertionIndex(modulatorIds, modulator.id, capturedModulatorOrder);
            restored.splice(index, 0, copyModulator(modulator));
            changed = true;
        }
    }
    for (const { modulatorId, mapping, targetOrder } of incomingMappings) {
        const index = restored.findIndex(({ id }) => id === modulatorId);
        const modulator = restored[index];
        if (!modulator || modulator.mappings.some((candidate) => sameMapping(candidate, mapping))) {
            continue;
        }
        restored[index] = { ...modulator, mappings: insertMapping(modulator.mappings, mapping, targetOrder) };
        changed = true;
    }

    // Writing an unchanged list would add the slot to a document that never had one.
    if (changed) {
        modulationStore.set({ modulators: restored });
    }
}
