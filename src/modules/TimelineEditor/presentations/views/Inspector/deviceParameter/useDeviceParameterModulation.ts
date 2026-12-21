import { TRACK_COLOR_PRESETS } from '#/components/daw/colorPresets';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import {
    modulationDragPreviewStore,
    modulationRuntimeStore,
    modulationStore,
    type ModulationStoreState,
} from '#/modules/Automation/stores';

export type ParameterMapping = { modulatorId: string; amount: number };
export type ParameterHalo = {
    id: string;
    amount: number;
    color: string;
    activity: number;
    preview?: boolean;
};

const NO_PARAMETER_MAPPINGS: ParameterMapping[] = [];
const NO_ACTIVITIES: number[] = [];
const NO_SOURCE_IDS: string[] = [];

function sourceHash(id: string): number {
    let hash = 2166136261;
    for (const character of id) {
        hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
    }
    return hash >>> 0;
}

function colorForSource(id: string, usedColors: Set<string>): string {
    const first = sourceHash(id) % TRACK_COLOR_PRESETS.length;
    for (let offset = 0; offset < TRACK_COLOR_PRESETS.length; offset += 1) {
        const preset = TRACK_COLOR_PRESETS[(first + offset) % TRACK_COLOR_PRESETS.length];
        if (preset === undefined) {
            continue;
        }
        const color = `color-mix(in oklch, ${preset} 55%, white)`;
        if (!usedColors.has(color)) {
            usedColors.add(color);
            return color;
        }
    }
    // Probe no more candidates than the number already taken. Fractional hues
    // keep distinct fallback colors when the integer hue circle wraps.
    const firstHue = (sourceHash(id) + usedColors.size * 137) % 360;
    for (let offset = 0; offset <= usedColors.size; offset += 1) {
        const hue = (firstHue + offset * 137.507764) % 360;
        const color = `oklch(0.72 0.13 ${hue.toFixed(6)})`;
        if (!usedColors.has(color)) {
            usedColors.add(color);
            return color;
        }
    }
    throw new Error('No unused modulation color');
}

function sourceIdsEqual(left: string[], right: string[]): boolean {
    return left.length === right.length && left.every((id, index) => id === right[index]);
}

function colorsForSources(sourceIds: string[]): Map<string, string> {
    const colors = new Map<string, string>();
    const usedColors = new Set<string>();
    for (const id of sourceIds) {
        colors.set(id, colorForSource(id, usedColors));
    }
    return colors;
}

/**
 * Pull the mappings that target this exact (trackId, deviceId, paramId) triple out of
 * every enabled modulator. `useDeviceParameterModulation` passes a fresh closure over this
 * function on every render, so the scan itself is not skipped by reference identity — it
 * re-runs each render this hook participates in. What's actually cached is the *result*:
 * `parameterMappingsEqual` (below) keeps the returned array reference stable across renders
 * whose mapping set is unchanged, so the runtime-value selector downstream only sees a "new"
 * mappings input when a mapping genuinely changed, not on every recompute.
 */
function selectParameterMappings(
    state: ModulationStoreState | null,
    trackId: string,
    deviceId: string,
    paramId: string
): ParameterMapping[] {
    let mappings: ParameterMapping[] | undefined;
    for (const mod of state?.modulators ?? []) {
        if (!mod.enabled) {
            continue;
        }
        for (const mapping of mod.mappings) {
            if (
                mapping.targetTrackId === trackId &&
                mapping.targetDeviceId === deviceId &&
                mapping.targetParamId === paramId
            ) {
                mappings ??= [];
                mappings.push({ modulatorId: mod.id, amount: mapping.amount });
            }
        }
    }
    return mappings?.sort((left, right) => left.modulatorId.localeCompare(right.modulatorId)) ?? NO_PARAMETER_MAPPINGS;
}

function parameterMappingsEqual(a: ParameterMapping[], b: ParameterMapping[]): boolean {
    if (a === b) {
        return true;
    }
    if (a.length !== b.length) {
        return false;
    }
    return a.every((mapping, index) => {
        const other = b[index];
        return other !== undefined && mapping.modulatorId === other.modulatorId && mapping.amount === other.amount;
    });
}

function selectModulationActivities(
    runtimeState: { runtimeValues: Record<string, number> } | null,
    mappings: ParameterMapping[]
): number[] {
    if (mappings.length === 0) {
        return NO_ACTIVITIES;
    }
    return mappings.map((mapping) => runtimeState?.runtimeValues[mapping.modulatorId] ?? 0);
}

function activitiesEqual(left: number[], right: number[]): boolean {
    return left.length === right.length && left.every((activity, index) => Object.is(activity, right[index]));
}

export type DeviceParameterModulationResult = {
    sourceColors: Map<string, string>;
    modulations: ParameterHalo[];
    draggedModulatorId: string | null;
    draggedSourceAuthority: { isCurrent: () => boolean } | null;
    draggedSourceEnabled: boolean;
};

type DeviceParameterModulationInput = {
    trackId: string;
    deviceId: string;
    paramId: string;
};

/** Runtime ticks for unrelated sources keep the returned selection unchanged. */
export const useDeviceParameterModulation = ({
    trackId,
    deviceId,
    paramId,
}: DeviceParameterModulationInput): DeviceParameterModulationResult => {
    // Allocate across the full source set so each target and hover sees the same color.
    const sourceIds = useStoreSelector(
        modulationStore,
        (state) => state?.modulators.map((modulator) => modulator.id).sort() ?? NO_SOURCE_IDS,
        sourceIdsEqual
    );
    const sourceColors = colorsForSources(sourceIds);
    const mappings = useStoreSelector(
        modulationStore,
        (state) => selectParameterMappings(state, trackId, deviceId, paramId),
        parameterMappingsEqual
    );
    const activities = useStoreSelector(
        modulationRuntimeStore,
        (state) => selectModulationActivities(state, mappings),
        activitiesEqual
    );
    const modulations: ParameterHalo[] = [];
    for (const [index, mapping] of mappings.entries()) {
        const color = sourceColors.get(mapping.modulatorId);
        if (color !== undefined) {
            modulations.push({
                id: mapping.modulatorId,
                amount: mapping.amount,
                color,
                activity: activities[index] ?? 0,
            });
        }
    }
    const draggedModulatorId = useStoreSelector(modulationDragPreviewStore, (state) => state?.modulatorId ?? null);
    const draggedSourceAuthority = useStoreSelector(
        modulationDragPreviewStore,
        (state) => state?.projectAuthority ?? null
    );
    const draggedSourceEnabled = useStoreSelector(
        modulationStore,
        (state) =>
            state?.modulators.some((modulator) => modulator.id === draggedModulatorId && modulator.enabled) ?? false
    );
    return { sourceColors, modulations, draggedModulatorId, draggedSourceAuthority, draggedSourceEnabled };
};
