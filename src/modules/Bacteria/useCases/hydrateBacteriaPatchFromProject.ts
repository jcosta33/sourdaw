import { type Device, trackStore } from '#/modules/Arrangement/stores';
import { getValueWhenDeviceParameterIsAbsent } from '#/modules/Arrangement/useCases';

import { decodeBacteriaBody, NO_BODY_INDEX } from '../models/BacteriaBodyIndex';
import { keyCrossovers, readPlayedCrossovers } from '../models/BacteriaCrossovers';
import { fromBacteriaModAssignmentsState, rowsEqual } from '../models/BacteriaModAssignmentsState';
import {
    type BacteriaBand,
    type BacteriaCrossoverMode,
    type BacteriaDistortionMode,
    type BacteriaFilterMode,
    type BacteriaGrainWindow,
    type BacteriaModAssignment,
    type BacteriaPatch,
    type BacteriaRoutingMode,
    clampDriveCurveHandle,
    DEFAULT_BAND,
    DEFAULT_PATCH,
} from '../models/BacteriaPatch';
import { fromBacteriaSnapshotsState, snapshotsEqual } from '../models/BacteriaSnapshotsState';
import {
    getBacteriaState,
    getHydratedBacteriaDeviceState,
    isBacteriaPatchHydrated,
    loadBacteriaPatch,
    markBacteriaPatchHydrated,
} from '../stores/bacteriaStore';

import { bacteriaFactoryPatchPublication } from './bacteriaParamBridge/bacteriaFactoryPatchPublication';
import {
    CROSSOVER_MODE_INDEX,
    DISTORTION_MODE_INDEX,
    FILTER_MODE_INDEX,
    GRAIN_WINDOW_INDEX,
    ROUTING_MODE_INDEX,
} from './bacteriaParamBridge/helpers';
import { pushBacteriaModAssignmentsToEngine } from './bacteriaParamBridge/pushBacteriaModAssignmentsToEngine';

/**
 * Reverse index tables for the bridge's mode encodings. `parameterValues`
 * holds what `persistDeviceParam` wrote — the engine's numbers — so an enum
 * field is read back through the same tables `encodePatchValue` writes with.
 * A stored index outside a table leaves that field at its current value: a
 * corrupt record must not be silently reinterpreted as mode 0.
 */
const CROSSOVER_MODE_NAMES = Object.keys(CROSSOVER_MODE_INDEX);
const DISTORTION_MODE_NAMES = Object.keys(DISTORTION_MODE_INDEX);
const FILTER_MODE_NAMES = Object.keys(FILTER_MODE_INDEX);
const GRAIN_WINDOW_NAMES = Object.keys(GRAIN_WINDOW_INDEX);
const ROUTING_MODE_NAMES = Object.keys(ROUTING_MODE_INDEX);

function nameAt(names: readonly string[], stored: number | undefined): string | null {
    if (!isFiniteNumber(stored) || !Number.isInteger(stored) || stored < 0 || stored >= names.length) {
        return null;
    }
    return names[stored] ?? null;
}

const NUMERIC_GLOBAL_FIELDS = [
    'mix',
    'outputGain',
    'inputGain',
    'bandCount',
    'crossoverFreq1',
    'crossoverFreq2',
    'crossoverFreq3',
    'crossoverFreq4',
    'crossoverFreq5',
    'crossoverSlope',
    'macro1',
    'macro2',
    'macro3',
    'macro4',
    'macro5',
    'macro6',
    'macro7',
    'macro8',
    'lfo1Rate',
    'lfo1Shape',
    'lfo1Amount',
    'lfo2Rate',
    'lfo2Shape',
    'lfo2Amount',
    'envFollowerAttack',
    'envFollowerRelease',
    'stepSeqSteps',
    'stepSeqRate',
    'lorenzSigma',
    'lorenzRho',
    'lorenzBeta',
    'lorenzSpeed',
] as const satisfies readonly (keyof BacteriaPatch)[];

const BOOLEAN_GLOBAL_FIELDS = ['bypass', 'lfo1Sync', 'lfo2Sync'] as const satisfies readonly (keyof BacteriaPatch)[];

const NUMERIC_BAND_FIELDS = [
    'gain',
    'oversampling',
    'drive',
    'asymmetry',
    'foldbackThreshold',
    'bitDepth',
    'sampleRateReduce',
    'tubeBias',
    'breakdownDepth',
    'filterCutoff',
    'filterResonance',
    'filterEnvAmount',
    'filterEnvAttack',
    'filterEnvRelease',
    'chorusRate',
    'chorusDepth',
    'chorusFeedback',
    'chorusMix',
    'phaserRate',
    'phaserDepth',
    'phaserFeedback',
    'phaserMix',
    'grainSize',
    'grainDensity',
    'grainPosOffset',
    'grainPitch',
    'grainMix',
    'spectralBlur',
    'spectralMix',
    'freqShiftHz',
    'freqShiftMix',
    'lofiAmount',
    'codecArtifact',
    'convolutionMix',
    'convolutionSeparation',
] as const satisfies readonly (keyof BacteriaBand)[];

const DRIVE_CURVE_HANDLE_FIELDS = [
    'driveCurveX1',
    'driveCurveY1',
    'driveCurveX2',
    'driveCurveY2',
] as const satisfies readonly (keyof BacteriaBand)[];

const BOOLEAN_BAND_FIELDS = [
    'enabled',
    'solo',
    'mute',
    'distortionEnabled',
    'filterEnabled',
    'granularEnabled',
    'spectralEnabled',
    'modulationEnabled',
    'convolutionEnabled',
    'freqShiftEnabled',
    'chorusEnabled',
    'lofiEnabled',
    'phaserEnabled',
    'grainFreeze',
    'spectralFreeze',
] as const satisfies readonly (keyof BacteriaBand)[];

/**
 * Band fields that keep their session value while the device stores none. Every
 * other one is a control whose undo removes the value it first saved.
 */
const KEPT_WHEN_ABSENT = new Set<keyof BacteriaBand>([
    'oversampling',
    'breakdownDepth',
    'enabled',
    'modulationEnabled',
]);

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

/** The bridge persists booleans as its 0/1 encoding; 0.5 is the decode threshold. */
function isStoredTrue(stored: number): boolean {
    return stored > 0.5;
}

function hydrateNumericGlobalFields(patch: BacteriaPatch, parameters: Record<string, number>): BacteriaPatch {
    let next = patch;
    for (const field of NUMERIC_GLOBAL_FIELDS) {
        // Undo removes a parameter that was absent before the action; fall back to the default.
        let fallback: number | undefined;
        if (
            field === 'inputGain' ||
            field === 'mix' ||
            field === 'outputGain' ||
            field === 'bandCount' ||
            field === 'crossoverSlope'
        ) {
            fallback = DEFAULT_PATCH[field];
        }
        const stored = parameters[field] ?? fallback;
        if (isFiniteNumber(stored) && !Object.is(next[field], stored)) {
            next = { ...next, [field]: stored };
        }
    }
    return next;
}

/**
 * The patch with its routing table replaced by the device's decoded chunk, or
 * the same patch reference when there is nothing to project.
 */
function projectRoutingTable(
    patch: BacteriaPatch,
    deviceState: unknown,
    replacement?: BacteriaModAssignment[]
): BacteriaPatch {
    const decoded = replacement ?? fromBacteriaModAssignmentsState(deviceState);
    if (decoded === null || rowsEqual(decoded, patch.modAssignments)) {
        return patch;
    }
    return { ...patch, modAssignments: decoded };
}

/**
 * The patch with its XY-morph snapshots replaced by the device's decoded chunk,
 * or the same patch reference when there is nothing to project.
 *
 * An absent or malformed chunk normally leaves the session snapshots alone.
 * When an already-hydrated device loses a chunk that decoded to snapshots,
 * however, the project's new absent-chunk meaning is the canonical empty
 * corners: projecting those replaces the stale session corners.
 */
function projectSnapshots(patch: BacteriaPatch, deviceState: unknown, snapshotsLost: boolean): BacteriaPatch {
    const decoded = fromBacteriaSnapshotsState(deviceState);
    const snapshots = decoded ?? (snapshotsLost ? DEFAULT_PATCH.snapshots : null);
    if (snapshots === null || snapshotsEqual(snapshots, patch.snapshots)) {
        return patch;
    }
    return { ...patch, snapshots };
}

type FactoryProjection = {
    name: string;
    parameterValues: Record<string, number>;
    /** Absent when the write does not own the routing table. */
    modAssignments?: BacteriaModAssignment[];
};

function hydrateGlobalModes(patch: BacteriaPatch, parameterValues: Record<string, number>): BacteriaPatch {
    let next = patch;
    // As with the numbers, undo of a first choice leaves none saved.
    const savedMode = parameterValues.crossoverMode ?? CROSSOVER_MODE_INDEX[DEFAULT_PATCH.crossoverMode];
    const crossoverMode = nameAt(CROSSOVER_MODE_NAMES, savedMode);
    if (crossoverMode !== null && next.crossoverMode !== crossoverMode) {
        next = { ...next, crossoverMode: crossoverMode as BacteriaCrossoverMode };
    }
    const savedRouting = parameterValues.globalRouting ?? ROUTING_MODE_INDEX[DEFAULT_PATCH.globalRouting];
    const globalRouting = nameAt(ROUTING_MODE_NAMES, savedRouting);
    if (globalRouting !== null && next.globalRouting !== globalRouting) {
        next = { ...next, globalRouting: globalRouting as BacteriaRoutingMode };
    }
    return next;
}

function projectPatchParameters(patch: BacteriaPatch, parameterValues: Record<string, number>): BacteriaPatch {
    // Corners saved out of order are not what plays, and the panel shows what plays.
    const corners = Object.fromEntries(keyCrossovers(readPlayedCrossovers(parameterValues)));
    let next = hydrateNumericGlobalFields(patch, { ...parameterValues, ...corners });
    for (const field of BOOLEAN_GLOBAL_FIELDS) {
        let stored = parameterValues[field];
        if (field === 'bypass') {
            stored ??= Number(DEFAULT_PATCH.bypass);
        }
        if (isFiniteNumber(stored) && !Object.is(next[field], isStoredTrue(stored))) {
            next = { ...next, [field]: isStoredTrue(stored) };
        }
    }

    for (let bandIndex = 0; bandIndex < next.bands.length; bandIndex++) {
        const hydrated = hydrateBandFromProject(next.bands[bandIndex]!, bandIndex, parameterValues);
        if (hydrated !== next.bands[bandIndex]) {
            next = {
                ...next,
                bands: next.bands.map((band, index) => (index === bandIndex ? hydrated : band)),
            };
        }
    }
    return hydrateGlobalModes(next, parameterValues);
}

function modAssignmentsChunkChanged(previousDeviceState: unknown, nextDeviceState: unknown): boolean {
    if (previousDeviceState === nextDeviceState) {
        return false;
    }
    const next = fromBacteriaModAssignmentsState(nextDeviceState);
    if (next === null) {
        return false;
    }
    const prev = fromBacteriaModAssignmentsState(previousDeviceState);
    return prev === null || !rowsEqual(prev, next);
}

function snapshotsChunkChanged(previousDeviceState: unknown, nextDeviceState: unknown): boolean {
    if (previousDeviceState === nextDeviceState) {
        return false;
    }
    const next = fromBacteriaSnapshotsState(nextDeviceState);
    const prev = fromBacteriaSnapshotsState(previousDeviceState);
    if (next === null) {
        return prev !== null;
    }
    return prev === null || !snapshotsEqual(prev, next);
}

type ProjectDevicePatchInput = {
    current: BacteriaPatch;
    device: Device;
    factory?: FactoryProjection;
    alreadyHydrated: boolean;
    previousDeviceState: unknown;
};

function mergeProjectParameters(
    deviceParameters: Record<string, number> | undefined,
    factory?: FactoryProjection
): Record<string, number> | undefined {
    if (!factory) {
        return deviceParameters;
    }
    return { ...deviceParameters, ...factory.parameterValues };
}

function snapshotsLost(previousDeviceState: unknown, nextDeviceState: unknown, alreadyHydrated: boolean): boolean {
    return (
        alreadyHydrated &&
        fromBacteriaSnapshotsState(previousDeviceState) !== null &&
        fromBacteriaSnapshotsState(nextDeviceState) === null
    );
}

type ProjectSnapshotsFromDeviceStateInput = {
    patch: BacteriaPatch;
    deviceState: unknown;
    previousDeviceState: unknown;
    alreadyHydrated: boolean;
    projectAllChunks: boolean;
};

function projectSnapshotsFromDeviceState({
    patch,
    deviceState,
    previousDeviceState,
    alreadyHydrated,
    projectAllChunks,
}: ProjectSnapshotsFromDeviceStateInput): BacteriaPatch {
    if (!projectAllChunks && !snapshotsChunkChanged(previousDeviceState, deviceState)) {
        return patch;
    }
    return projectSnapshots(patch, deviceState, snapshotsLost(previousDeviceState, deviceState, alreadyHydrated));
}

function projectDevicePatch({
    current,
    device,
    factory,
    alreadyHydrated,
    previousDeviceState,
}: ProjectDevicePatchInput): { patch: BacteriaPatch; routingChanged: boolean } {
    let named = current;
    if (factory && factory.name !== current.name) {
        named = { ...current, name: factory.name };
    }
    const projectAllChunks = factory?.modAssignments !== undefined || !alreadyHydrated;
    let routed = named;
    if (projectAllChunks || modAssignmentsChunkChanged(previousDeviceState, device.deviceState)) {
        routed = projectRoutingTable(named, device.deviceState, factory?.modAssignments);
    }
    let patch = projectSnapshotsFromDeviceState({
        patch: routed,
        deviceState: device.deviceState,
        previousDeviceState,
        alreadyHydrated,
        projectAllChunks,
    });
    const parameterValues = mergeProjectParameters(device.parameterValues, factory);
    if (parameterValues) {
        patch = projectPatchParameters(patch, parameterValues);
    }
    return { patch, routingChanged: factory === undefined && routed !== named };
}

/**
 * Hydrate the Bacteria session store from the device's persisted
 * `parameterValues` and its `modAssignments` / `snapshots` `deviceState` chunks.
 *
 * The panel store holds defaults until its own first write, so a project
 * loaded with nondefault parameters — and any later command, undo, or
 * collaborator write that changes project truth without this panel's setter —
 * would leave the visible controls describing a patch nobody is hearing. This
 * read-only projection keeps the owning store aligned with project truth.
 *
 * The routing table rides the same projection for a different reason: the load
 * subscriber restores only that piece of `BacteriaPatch`, and only once a live
 * worklet has actually emitted `audioDevice.loaded`. An edit made before that —
 * or a headless session where no live node is ever built — otherwise computes
 * its add against the store's still-empty table and commits over whatever the
 * document already held. Projecting the chunk here, on mount and on every
 * `deviceState` change, gives every edit something to build on regardless of
 * whether the live path has run yet.
 *
 * A routing table the projection actually changes is also pushed to the live
 * engine through {@link pushBacteriaModAssignmentsToEngine}: a collaborator's
 * write can move the document's chunk out from under a mounted, already-loaded
 * panel with no store setter in the call path, and without this the node keeps
 * playing the routing it loaded with while the panel, save, and export all
 * describe the new one. This reaches only a *mounted* panel, since it is this
 * hydrator's own effect that runs the projection; a foreign change with no
 * panel mounted still reaches nothing live.
 */
export function hydrateBacteriaPatchFromProject(deviceId: string, factory?: FactoryProjection): void {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return;
    }

    const device = tracks.flatMap((track) => track.devices).find((candidate) => candidate.id === deviceId);
    if (!device || device.type !== 'bacteria') {
        return;
    }
    if (!factory && bacteriaFactoryPatchPublication.matches(device)) {
        // The published factory action applies its scalars and routing table together.
        return;
    }

    const current = getBacteriaState(deviceId).patch;
    const { patch, routingChanged } = projectDevicePatch({
        current,
        device,
        factory,
        alreadyHydrated: isBacteriaPatchHydrated(deviceId),
        previousDeviceState: getHydratedBacteriaDeviceState(deviceId),
    });
    if (patch !== current) {
        loadBacteriaPatch(deviceId, patch);
    }
    markBacteriaPatchHydrated(deviceId, device.deviceState);
    if (routingChanged) {
        pushBacteriaModAssignmentsToEngine(deviceId, patch.modAssignments);
    }
}

function hydrateBandFromProject(
    band: BacteriaBand,
    bandIndex: number,
    parameterValues: Record<string, number>
): BacteriaBand {
    let next = band;
    const storedBandValue = (key: string): number | undefined => parameterValues[`band${bandIndex}_${key}`];
    const playedBandValue = (key: keyof BacteriaBand, defaultValue: number): number | undefined => {
        const stored = storedBandValue(key);
        if (stored !== undefined || KEPT_WHEN_ABSENT.has(key)) {
            return stored;
        }
        const absent = getValueWhenDeviceParameterIsAbsent({
            deviceType: 'bacteria',
            paramId: `band${bandIndex}_${key}`,
            savedValues: parameterValues,
        });
        return absent ?? defaultValue;
    };

    for (const field of NUMERIC_BAND_FIELDS) {
        const stored = playedBandValue(field, DEFAULT_BAND[field]);
        if (isFiniteNumber(stored) && !Object.is(next[field], stored)) {
            next = { ...next, [field]: stored };
        }
    }

    for (const field of BOOLEAN_BAND_FIELDS) {
        const stored = playedBandValue(field, Number(DEFAULT_BAND[field]));
        if (isFiniteNumber(stored) && !Object.is(next[field], isStoredTrue(stored))) {
            next = { ...next, [field]: isStoredTrue(stored) };
        }
    }

    return hydrateBandModes(hydrateDriveCurve(next, playedBandValue), storedBandValue, playedBandValue);
}

/**
 * A band that neither saves a curve nor plays a device-wide one has none: it
 * never had one, or undo took its first drawing back. Its handles stand where a
 * first drawing starts, whatever is stored: people editing at once each have
 * their values merged on their own, which can leave a moved handle on such a band.
 */
function hydrateDriveCurve(
    band: BacteriaBand,
    playedBandValue: (key: keyof BacteriaBand, defaultValue: number) => number | undefined
): BacteriaBand {
    let next = band;

    const drawn = isStoredTrue(playedBandValue('driveCurveDrawn', Number(DEFAULT_BAND.driveCurveDrawn)) ?? 0);
    if (next.driveCurveDrawn !== drawn) {
        next = { ...next, driveCurveDrawn: drawn };
    }

    for (const field of DRIVE_CURVE_HANDLE_FIELDS) {
        let handle = DEFAULT_BAND[field];
        if (drawn) {
            const played = playedBandValue(field, DEFAULT_BAND[field]);
            if (isFiniteNumber(played)) {
                handle = clampDriveCurveHandle(played);
            }
        }
        if (!Object.is(next[field], handle)) {
            next = { ...next, [field]: handle };
        }
    }

    return next;
}

function hydrateBandModes(
    band: BacteriaBand,
    storedBandValue: (key: string) => number | undefined,
    playedBandValue: (key: keyof BacteriaBand, defaultValue: number) => number | undefined
): BacteriaBand {
    let next = band;

    const distortionMode = nameAt(
        DISTORTION_MODE_NAMES,
        playedBandValue('distortionMode', DISTORTION_MODE_INDEX[DEFAULT_BAND.distortionMode])
    );
    if (distortionMode !== null && next.distortionMode !== distortionMode) {
        next = { ...next, distortionMode: distortionMode as BacteriaDistortionMode };
    }

    const filterMode = nameAt(
        FILTER_MODE_NAMES,
        playedBandValue('filterMode', FILTER_MODE_INDEX[DEFAULT_BAND.filterMode])
    );
    if (filterMode !== null && next.filterMode !== filterMode) {
        next = { ...next, filterMode: filterMode as BacteriaFilterMode };
    }

    const grainWindow = nameAt(GRAIN_WINDOW_NAMES, storedBandValue('grainWindow'));
    if (grainWindow !== null && next.grainWindow !== grainWindow) {
        next = { ...next, grainWindow: grainWindow as BacteriaGrainWindow };
    }

    const routingMode = nameAt(ROUTING_MODE_NAMES, storedBandValue('routingMode'));
    if (routingMode !== null && next.routingMode !== routingMode) {
        next = { ...next, routingMode: routingMode as BacteriaRoutingMode };
    }

    // A band with no stored body has none: it never had one, or undo took its
    // first one back.
    const convolutionIr = decodeBacteriaBody(storedBandValue('convolutionIr') ?? NO_BODY_INDEX);
    if (convolutionIr !== null && next.convolutionIr !== convolutionIr) {
        next = { ...next, convolutionIr };
    }

    return next;
}
