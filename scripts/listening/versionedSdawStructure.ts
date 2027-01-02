import { isRecord } from './dsp';

export type ClipStructureSnapshot = {
    id: string;
    type: 'audio' | 'midi';
    startBeat: number;
    endBeat: number;
    fadeInBeats: number;
    fadeOutBeats: number;
    audioBufferId: string | null;
};

export type DeviceStructureSnapshot = {
    id: string;
    type: string;
    bypassed: boolean;
    parameterValues: Record<string, number>;
};

export type SendStructureSnapshot = {
    busId: string;
    gain: number;
    preFader: boolean;
};

export type TrackStructureSnapshot = {
    id: string;
    name: string;
    kind: string;
    gain: number;
    pan: number;
    muted: boolean;
    outputId: string;
    clips: ClipStructureSnapshot[];
    devices: DeviceStructureSnapshot[];
    sends: SendStructureSnapshot[];
};

export type AutomationLaneStructureSnapshot = {
    trackId: string;
    parameterId: string;
    enabled: boolean;
    points: Array<{ beat: number; value: number }>;
};

export type CompRegionStructureSnapshot = {
    takeId: string;
    startBeat: number;
    endBeat: number;
};

export type TakeLaneStructureSnapshot = {
    trackId: string;
    laneCount: number;
    compRegionCount: number;
    compRegions: CompRegionStructureSnapshot[];
};

export type TempoEventStructureSnapshot = {
    beat: number;
    bpm: number;
};

export type SidechainRouteStructureSnapshot = {
    sourceTrackId: string;
    targetTrackId: string;
    targetDeviceId: string;
};

export type YeastRackStructureSnapshot = {
    deviceId: string;
    processorTypes: string[];
};

export type ModulationMappingSnapshot = {
    targetTrackId: string;
    targetDeviceId: string;
    targetParamId: string;
    amount: number;
};

export type ModulationStructureSnapshot = {
    id: string;
    trackId: string;
    kind: string;
    enabled: boolean;
    mappings: ModulationMappingSnapshot[];
};

export type ProjectStructureSnapshot = {
    tracks: TrackStructureSnapshot[];
    automationLanes: AutomationLaneStructureSnapshot[];
    takeLanes: TakeLaneStructureSnapshot[];
    tempoEvents: TempoEventStructureSnapshot[];
    sidechainRoutes: SidechainRouteStructureSnapshot[];
    yeastRacks: YeastRackStructureSnapshot[];
    modulations: ModulationStructureSnapshot[];
};

const NUMERIC_EPSILON = 1e-6;

function reqString(value: unknown, label: string): string {
    if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`${label} must be a non-empty string.`);
    }
    return value;
}

function reqBoolean(value: unknown, label: string): boolean {
    if (typeof value !== 'boolean') {
        throw new TypeError(`${label} must be a boolean.`);
    }
    return value;
}

function reqNumber(value: unknown, label: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new TypeError(`${label} must be a finite number.`);
    }
    return value;
}

function reqArray(value: unknown, label: string): unknown[] {
    if (!Array.isArray(value)) {
        throw new TypeError(`${label} must be an array.`);
    }
    return value;
}

function parseClipSnapshot(raw: unknown, label: string): ClipStructureSnapshot {
    if (!isRecord(raw)) {
        throw new Error(`${label} must be an object.`);
    }
    const type = raw.type;
    if (type !== 'audio' && type !== 'midi') {
        throw new Error(`${label}.type must be 'audio' or 'midi'.`);
    }
    const bufferId = raw.audioBufferId === null ? null : reqString(raw.audioBufferId, `${label}.audioBufferId`);
    return {
        id: reqString(raw.id, `${label}.id`),
        type,
        startBeat: reqNumber(raw.startBeat, `${label}.startBeat`),
        endBeat: reqNumber(raw.endBeat, `${label}.endBeat`),
        fadeInBeats: reqNumber(raw.fadeInBeats, `${label}.fadeInBeats`),
        fadeOutBeats: reqNumber(raw.fadeOutBeats, `${label}.fadeOutBeats`),
        audioBufferId: bufferId,
    };
}

function parseDeviceSnapshot(raw: unknown, label: string): DeviceStructureSnapshot {
    if (!isRecord(raw) || !isRecord(raw.parameterValues)) {
        throw new Error(`${label} must be a device snapshot object.`);
    }
    const parameterValues: Record<string, number> = {};
    for (const [key, value] of Object.entries(raw.parameterValues)) {
        parameterValues[key] = reqNumber(value, `${label}.parameterValues.${key}`);
    }
    return {
        id: reqString(raw.id, `${label}.id`),
        type: reqString(raw.type, `${label}.type`),
        bypassed: reqBoolean(raw.bypassed, `${label}.bypassed`),
        parameterValues,
    };
}

function parseSendSnapshot(raw: unknown, label: string): SendStructureSnapshot {
    if (!isRecord(raw)) {
        throw new Error(`${label} must be an object.`);
    }
    return {
        busId: reqString(raw.busId, `${label}.busId`),
        gain: reqNumber(raw.gain, `${label}.gain`),
        preFader: reqBoolean(raw.preFader, `${label}.preFader`),
    };
}

function parseTrackSnapshot(raw: unknown, label: string): TrackStructureSnapshot {
    if (!isRecord(raw)) {
        throw new Error(`${label} must be an object.`);
    }
    return {
        id: reqString(raw.id, `${label}.id`),
        name: reqString(raw.name, `${label}.name`),
        kind: reqString(raw.kind, `${label}.kind`),
        gain: reqNumber(raw.gain, `${label}.gain`),
        pan: reqNumber(raw.pan, `${label}.pan`),
        muted: reqBoolean(raw.muted, `${label}.muted`),
        outputId: reqString(raw.outputId, `${label}.outputId`),
        clips: reqArray(raw.clips, `${label}.clips`).map((clip, i) => parseClipSnapshot(clip, `${label}.clips[${i}]`)),
        devices: reqArray(raw.devices, `${label}.devices`).map((dev, i) =>
            parseDeviceSnapshot(dev, `${label}.devices[${i}]`)
        ),
        sends: reqArray(raw.sends, `${label}.sends`).map((send, i) => parseSendSnapshot(send, `${label}.sends[${i}]`)),
    };
}

function parseAutomationLaneSnapshot(raw: unknown, label: string): AutomationLaneStructureSnapshot {
    if (!isRecord(raw)) {
        throw new Error(`${label} must be an object.`);
    }
    const points = reqArray(raw.points, `${label}.points`).map((pt, index) => {
        if (!isRecord(pt)) {
            throw new Error(`${label}.points[${index}] must be an object.`);
        }
        return {
            beat: reqNumber(pt.beat, `${label}.points[${index}].beat`),
            value: reqNumber(pt.value, `${label}.points[${index}].value`),
        };
    });
    return {
        trackId: reqString(raw.trackId, `${label}.trackId`),
        parameterId: reqString(raw.parameterId, `${label}.parameterId`),
        enabled: reqBoolean(raw.enabled, `${label}.enabled`),
        points,
    };
}

function parseTakeLaneSnapshot(raw: unknown, label: string): TakeLaneStructureSnapshot {
    if (!isRecord(raw)) {
        throw new Error(`${label} must be an object.`);
    }
    const compRegions = reqArray(raw.compRegions, `${label}.compRegions`).map((region, index) => {
        if (!isRecord(region)) {
            throw new Error(`${label}.compRegions[${index}] must be an object.`);
        }
        return {
            takeId: reqString(region.takeId, `${label}.compRegions[${index}].takeId`),
            startBeat: reqNumber(region.startBeat, `${label}.compRegions[${index}].startBeat`),
            endBeat: reqNumber(region.endBeat, `${label}.compRegions[${index}].endBeat`),
        };
    });
    return {
        trackId: reqString(raw.trackId, `${label}.trackId`),
        laneCount: reqNumber(raw.laneCount, `${label}.laneCount`),
        compRegionCount: reqNumber(raw.compRegionCount, `${label}.compRegionCount`),
        compRegions,
    };
}

function parseModulationSnapshot(raw: unknown, label: string): ModulationStructureSnapshot {
    if (!isRecord(raw)) {
        throw new Error(`${label} must be an object.`);
    }
    const mappings = reqArray(raw.mappings, `${label}.mappings`).map((mapping, index) => {
        if (!isRecord(mapping)) {
            throw new Error(`${label}.mappings[${index}] must be an object.`);
        }
        return {
            targetTrackId: reqString(mapping.targetTrackId, `${label}.mappings[${index}].targetTrackId`),
            targetDeviceId: reqString(mapping.targetDeviceId, `${label}.mappings[${index}].targetDeviceId`),
            targetParamId: reqString(mapping.targetParamId, `${label}.mappings[${index}].targetParamId`),
            amount: reqNumber(mapping.amount, `${label}.mappings[${index}].amount`),
        };
    });
    return {
        id: reqString(raw.id, `${label}.id`),
        trackId: reqString(raw.trackId, `${label}.trackId`),
        kind: reqString(raw.kind, `${label}.kind`),
        enabled: reqBoolean(raw.enabled, `${label}.enabled`),
        mappings,
    };
}

export function parseStructureSnapshot(raw: unknown, label: string): ProjectStructureSnapshot {
    if (!isRecord(raw)) {
        throw new Error(`${label}.structure must be an object.`);
    }
    return {
        tracks: reqArray(raw.tracks, `${label}.tracks`).map((tr, i) => parseTrackSnapshot(tr, `${label}.tracks[${i}]`)),
        automationLanes: reqArray(raw.automationLanes, `${label}.automationLanes`).map((lane, i) =>
            parseAutomationLaneSnapshot(lane, `${label}.automationLanes[${i}]`)
        ),
        takeLanes: reqArray(raw.takeLanes, `${label}.takeLanes`).map((tl, i) =>
            parseTakeLaneSnapshot(tl, `${label}.takeLanes[${i}]`)
        ),
        tempoEvents: reqArray(raw.tempoEvents, `${label}.tempoEvents`).map((ev, i) => {
            if (!isRecord(ev)) {
                throw new Error(`${label}.tempoEvents[${i}] must be an object.`);
            }
            return {
                beat: reqNumber(ev.beat, `${label}.tempoEvents[${i}].beat`),
                bpm: reqNumber(ev.bpm, `${label}.tempoEvents[${i}].bpm`),
            };
        }),
        sidechainRoutes: reqArray(raw.sidechainRoutes, `${label}.sidechainRoutes`).map((route, i) => {
            if (!isRecord(route)) {
                throw new Error(`${label}.sidechainRoutes[${i}] must be an object.`);
            }
            return {
                sourceTrackId: reqString(route.sourceTrackId, `${label}.sidechainRoutes[${i}].sourceTrackId`),
                targetTrackId: reqString(route.targetTrackId, `${label}.sidechainRoutes[${i}].targetTrackId`),
                targetDeviceId: reqString(route.targetDeviceId, `${label}.sidechainRoutes[${i}].targetDeviceId`),
            };
        }),
        yeastRacks: reqArray(raw.yeastRacks, `${label}.yeastRacks`).map((rack, i) => {
            if (!isRecord(rack)) {
                throw new Error(`${label}.yeastRacks[${i}] must be an object.`);
            }
            return {
                deviceId: reqString(rack.deviceId, `${label}.yeastRacks[${i}].deviceId`),
                processorTypes: reqArray(rack.processorTypes, `${label}.yeastRacks[${i}].processorTypes`).map((tp, j) =>
                    reqString(tp, `${label}.yeastRacks[${i}].processorTypes[${j}]`)
                ),
            };
        }),
        modulations: reqArray(raw.modulations, `${label}.modulations`).map((mod, i) =>
            parseModulationSnapshot(mod, `${label}.modulations[${i}]`)
        ),
    };
}

function diffNumber(diffs: string[], path: string, actual: number, expected: number): void {
    if (!Number.isFinite(actual) || !Number.isFinite(expected) || Math.abs(actual - expected) > NUMERIC_EPSILON) {
        diffs.push(`${path}: actual=${String(actual)} expected=${String(expected)}`);
    }
}

function diffScalar(diffs: string[], path: string, actual: unknown, expected: unknown): void {
    if (typeof actual === 'number' && typeof expected === 'number') {
        diffNumber(diffs, path, actual, expected);
        return;
    }
    if (actual !== expected) {
        diffs.push(`${path}: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
    }
}

function compareDevices(
    diffs: string[],
    prefix: string,
    actual: readonly DeviceStructureSnapshot[],
    expected: readonly DeviceStructureSnapshot[]
): void {
    if (actual.length !== expected.length) {
        diffs.push(`${prefix}.devices.length: actual=${actual.length} expected=${expected.length}`);
        return;
    }
    for (let index = 0; index < expected.length; index++) {
        const act = actual[index]!;
        const exp = expected[index]!;
        const path = `${prefix}.devices[${index}]`;
        diffScalar(diffs, `${path}.id`, act.id, exp.id);
        diffScalar(diffs, `${path}.type`, act.type, exp.type);
        diffScalar(diffs, `${path}.bypassed`, act.bypassed, exp.bypassed);
        const keys = [...new Set([...Object.keys(act.parameterValues), ...Object.keys(exp.parameterValues)])].sort();
        for (const key of keys) {
            diffScalar(diffs, `${path}.parameterValues.${key}`, act.parameterValues[key], exp.parameterValues[key]);
        }
    }
}

function compareClipsAndSends(
    diffs: string[],
    prefix: string,
    actual: TrackStructureSnapshot,
    expected: TrackStructureSnapshot
): void {
    if (actual.clips.length !== expected.clips.length) {
        diffs.push(`${prefix}.clips.length: actual=${actual.clips.length} expected=${expected.clips.length}`);
    } else {
        for (let idx = 0; idx < expected.clips.length; idx++) {
            const actualClip = actual.clips[idx]!;
            const expectedClip = expected.clips[idx]!;
            diffScalar(diffs, `${prefix}.clips[${idx}].id`, actualClip.id, expectedClip.id);
            diffScalar(diffs, `${prefix}.clips[${idx}].type`, actualClip.type, expectedClip.type);
            diffNumber(diffs, `${prefix}.clips[${idx}].startBeat`, actualClip.startBeat, expectedClip.startBeat);
            diffNumber(diffs, `${prefix}.clips[${idx}].endBeat`, actualClip.endBeat, expectedClip.endBeat);
            diffNumber(diffs, `${prefix}.clips[${idx}].fadeInBeats`, actualClip.fadeInBeats, expectedClip.fadeInBeats);
            diffNumber(
                diffs,
                `${prefix}.clips[${idx}].fadeOutBeats`,
                actualClip.fadeOutBeats,
                expectedClip.fadeOutBeats
            );
            diffScalar(
                diffs,
                `${prefix}.clips[${idx}].audioBufferId`,
                actualClip.audioBufferId,
                expectedClip.audioBufferId
            );
        }
    }
    if (actual.sends.length !== expected.sends.length) {
        diffs.push(`${prefix}.sends.length: actual=${actual.sends.length} expected=${expected.sends.length}`);
    } else {
        for (let idx = 0; idx < expected.sends.length; idx++) {
            const actualSend = actual.sends[idx]!;
            const expectedSend = expected.sends[idx]!;
            diffScalar(diffs, `${prefix}.sends[${idx}].busId`, actualSend.busId, expectedSend.busId);
            diffNumber(diffs, `${prefix}.sends[${idx}].gain`, actualSend.gain, expectedSend.gain);
            diffScalar(diffs, `${prefix}.sends[${idx}].preFader`, actualSend.preFader, expectedSend.preFader);
        }
    }
}

function compareTracks(
    diffs: string[],
    actual: readonly TrackStructureSnapshot[],
    expected: readonly TrackStructureSnapshot[]
): void {
    if (actual.length !== expected.length) {
        diffs.push(`tracks.length: actual=${actual.length} expected=${expected.length}`);
        return;
    }
    for (let index = 0; index < expected.length; index++) {
        const act = actual[index]!;
        const exp = expected[index]!;
        const prefix = `tracks[${index}](${exp.id})`;
        diffScalar(diffs, `${prefix}.id`, act.id, exp.id);
        diffScalar(diffs, `${prefix}.name`, act.name, exp.name);
        diffScalar(diffs, `${prefix}.kind`, act.kind, exp.kind);
        diffNumber(diffs, `${prefix}.gain`, act.gain, exp.gain);
        diffNumber(diffs, `${prefix}.pan`, act.pan, exp.pan);
        diffScalar(diffs, `${prefix}.muted`, act.muted, exp.muted);
        diffScalar(diffs, `${prefix}.outputId`, act.outputId, exp.outputId);
        compareClipsAndSends(diffs, prefix, act, exp);
        compareDevices(diffs, prefix, act.devices, exp.devices);
    }
}

function compareAutomationLanes(
    diffs: string[],
    actual: readonly AutomationLaneStructureSnapshot[],
    expected: readonly AutomationLaneStructureSnapshot[]
): void {
    if (actual.length !== expected.length) {
        diffs.push(`automationLanes.length: actual=${actual.length} expected=${expected.length}`);
        return;
    }
    for (let i = 0; i < expected.length; i++) {
        const act = actual[i]!;
        const exp = expected[i]!;
        const prefix = `automationLanes[${i}]`;
        diffScalar(diffs, `${prefix}.trackId`, act.trackId, exp.trackId);
        diffScalar(diffs, `${prefix}.parameterId`, act.parameterId, exp.parameterId);
        diffScalar(diffs, `${prefix}.enabled`, act.enabled, exp.enabled);
        if (act.points.length !== exp.points.length) {
            diffs.push(`${prefix}.points.length: actual=${act.points.length} expected=${exp.points.length}`);
        } else {
            for (let j = 0; j < exp.points.length; j++) {
                diffNumber(diffs, `${prefix}.points[${j}].beat`, act.points[j]!.beat, exp.points[j]!.beat);
                diffNumber(diffs, `${prefix}.points[${j}].value`, act.points[j]!.value, exp.points[j]!.value);
            }
        }
    }
}

function compareTakeLanes(
    diffs: string[],
    actual: readonly TakeLaneStructureSnapshot[],
    expected: readonly TakeLaneStructureSnapshot[]
): void {
    if (actual.length !== expected.length) {
        diffs.push(`takeLanes.length: actual=${actual.length} expected=${expected.length}`);
        return;
    }
    for (let i = 0; i < expected.length; i++) {
        const act = actual[i]!;
        const exp = expected[i]!;
        diffScalar(diffs, `takeLanes[${i}].trackId`, act.trackId, exp.trackId);
        diffNumber(diffs, `takeLanes[${i}].laneCount`, act.laneCount, exp.laneCount);
        diffNumber(diffs, `takeLanes[${i}].compRegionCount`, act.compRegionCount, exp.compRegionCount);
        if (act.compRegions.length !== exp.compRegions.length) {
            const aLen = act.compRegions.length;
            const eLen = exp.compRegions.length;
            diffs.push(`takeLanes[${i}].compRegions.length: actual=${aLen} expected=${eLen}`);
        } else {
            for (let j = 0; j < exp.compRegions.length; j++) {
                const ar = act.compRegions[j]!;
                const er = exp.compRegions[j]!;
                diffScalar(diffs, `takeLanes[${i}].compRegions[${j}].takeId`, ar.takeId, er.takeId);
                diffNumber(diffs, `takeLanes[${i}].compRegions[${j}].startBeat`, ar.startBeat, er.startBeat);
                diffNumber(diffs, `takeLanes[${i}].compRegions[${j}].endBeat`, ar.endBeat, er.endBeat);
            }
        }
    }
}

function compareTempoAndSidechain(
    diffs: string[],
    actual: ProjectStructureSnapshot,
    expected: ProjectStructureSnapshot
): void {
    if (actual.tempoEvents.length !== expected.tempoEvents.length) {
        diffs.push(`tempoEvents.length: actual=${actual.tempoEvents.length} expected=${expected.tempoEvents.length}`);
    } else {
        for (let i = 0; i < expected.tempoEvents.length; i++) {
            diffNumber(diffs, `tempoEvents[${i}].beat`, actual.tempoEvents[i]!.beat, expected.tempoEvents[i]!.beat);
            diffNumber(diffs, `tempoEvents[${i}].bpm`, actual.tempoEvents[i]!.bpm, expected.tempoEvents[i]!.bpm);
        }
    }
    if (actual.sidechainRoutes.length !== expected.sidechainRoutes.length) {
        const aLen = actual.sidechainRoutes.length;
        const eLen = expected.sidechainRoutes.length;
        diffs.push(`sidechainRoutes.length: actual=${aLen} expected=${eLen}`);
    } else {
        for (let i = 0; i < expected.sidechainRoutes.length; i++) {
            const act = actual.sidechainRoutes[i]!;
            const exp = expected.sidechainRoutes[i]!;
            diffScalar(diffs, `sidechainRoutes[${i}].sourceTrackId`, act.sourceTrackId, exp.sourceTrackId);
            diffScalar(diffs, `sidechainRoutes[${i}].targetTrackId`, act.targetTrackId, exp.targetTrackId);
            diffScalar(diffs, `sidechainRoutes[${i}].targetDeviceId`, act.targetDeviceId, exp.targetDeviceId);
        }
    }
}

function compareYeastAndModulations(
    diffs: string[],
    actual: ProjectStructureSnapshot,
    expected: ProjectStructureSnapshot
): void {
    if (actual.yeastRacks.length !== expected.yeastRacks.length) {
        diffs.push(`yeastRacks.length: actual=${actual.yeastRacks.length} expected=${expected.yeastRacks.length}`);
    } else {
        for (let i = 0; i < expected.yeastRacks.length; i++) {
            const act = actual.yeastRacks[i]!;
            const exp = expected.yeastRacks[i]!;
            diffScalar(diffs, `yeastRacks[${i}].deviceId`, act.deviceId, exp.deviceId);
            if (act.processorTypes.length !== exp.processorTypes.length) {
                const aLen = act.processorTypes.length;
                const eLen = exp.processorTypes.length;
                diffs.push(`yeastRacks[${i}].processorTypes.length: actual=${aLen} expected=${eLen}`);
            } else {
                for (let j = 0; j < exp.processorTypes.length; j++) {
                    const p = `yeastRacks[${i}].processorTypes[${j}]`;
                    diffScalar(diffs, p, act.processorTypes[j], exp.processorTypes[j]);
                }
            }
        }
    }
    if (actual.modulations.length !== expected.modulations.length) {
        diffs.push(`modulations.length: actual=${actual.modulations.length} expected=${expected.modulations.length}`);
        return;
    }
    for (let i = 0; i < expected.modulations.length; i++) {
        const act = actual.modulations[i]!;
        const exp = expected.modulations[i]!;
        const prefix = `modulations[${i}]`;
        diffScalar(diffs, `${prefix}.id`, act.id, exp.id);
        diffScalar(diffs, `${prefix}.trackId`, act.trackId, exp.trackId);
        diffScalar(diffs, `${prefix}.kind`, act.kind, exp.kind);
        diffScalar(diffs, `${prefix}.enabled`, act.enabled, exp.enabled);
        if (act.mappings.length !== exp.mappings.length) {
            diffs.push(`${prefix}.mappings.length: actual=${act.mappings.length} expected=${exp.mappings.length}`);
        } else {
            for (let j = 0; j < exp.mappings.length; j++) {
                const am = act.mappings[j]!;
                const em = exp.mappings[j]!;
                diffScalar(diffs, `${prefix}.mappings[${j}].targetTrackId`, am.targetTrackId, em.targetTrackId);
                diffScalar(diffs, `${prefix}.mappings[${j}].targetDeviceId`, am.targetDeviceId, em.targetDeviceId);
                diffScalar(diffs, `${prefix}.mappings[${j}].targetParamId`, am.targetParamId, em.targetParamId);
                diffNumber(diffs, `${prefix}.mappings[${j}].amount`, am.amount, em.amount);
            }
        }
    }
}

export function compareProjectStructure(
    actual: ProjectStructureSnapshot,
    expected: ProjectStructureSnapshot
): string[] {
    const diffs: string[] = [];
    compareTracks(diffs, actual.tracks, expected.tracks);
    compareAutomationLanes(diffs, actual.automationLanes, expected.automationLanes);
    compareTakeLanes(diffs, actual.takeLanes, expected.takeLanes);
    compareTempoAndSidechain(diffs, actual, expected);
    compareYeastAndModulations(diffs, actual, expected);
    return diffs;
}
