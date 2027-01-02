import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { type AcousticReferenceMeasurement, type AcousticTolerances } from './bandLoudnessMetrics';
import { isRecord } from './dsp';

export const RELEASES_INDEX_SCHEMA = 'sourdaw.versioned-sdaw-releases/v1' as const;
export const RELEASE_MANIFEST_SCHEMA = 'sourdaw.versioned-sdaw-release/v1' as const;
export const DEFAULT_MAX_RELEASE_BYTES = 5 * 1024 * 1024;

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

export type TakeLaneStructureSnapshot = {
    trackId: string;
    laneCount: number;
    compRegionCount: number;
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

export type ProjectStructureSnapshot = {
    tracks: TrackStructureSnapshot[];
    automationLanes: AutomationLaneStructureSnapshot[];
    takeLanes: TakeLaneStructureSnapshot[];
    tempoEvents: TempoEventStructureSnapshot[];
    sidechainRoutes: SidechainRouteStructureSnapshot[];
    yeastRacks: YeastRackStructureSnapshot[];
};

export type VersionedSdawProjectEntry = {
    id: string;
    file: string;
    description: string;
    renderDurationBeats: number;
    audioFiles: Record<string, string>;
    structure: ProjectStructureSnapshot;
    sound: AcousticReferenceMeasurement;
    soundReason: string;
};

export type VersionedSdawReleaseManifest = {
    schema: typeof RELEASE_MANIFEST_SCHEMA;
    version: string;
    soundRecordReason: string;
    render: { sampleRate: number };
    tolerances: AcousticTolerances;
    projects: VersionedSdawProjectEntry[];
};

export type VersionedSdawReleasesIndex = {
    schema: typeof RELEASES_INDEX_SCHEMA;
    maxReleaseBytes: number;
    releases: string[];
};

function requireNonEmptyString(value: unknown, label: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`${label} must be a non-empty string.`);
    }
    return value;
}

function requireFiniteNumber(value: unknown, label: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`${label} must be a finite number.`);
    }
    return value;
}

function requireNonNegativeNumber(value: unknown, label: string): number {
    const parsed = requireFiniteNumber(value, label);
    if (parsed < 0) {
        throw new Error(`${label} must be non-negative.`);
    }
    return parsed;
}

function parseTolerances(raw: unknown): AcousticTolerances {
    if (!isRecord(raw)) {
        throw new Error('tolerances must be an object.');
    }
    return {
        integratedLufsDb: requireNonNegativeNumber(raw.integratedLufsDb, 'tolerances.integratedLufsDb'),
        truePeakDb: requireNonNegativeNumber(raw.truePeakDb, 'tolerances.truePeakDb'),
        perSecondDb: requireNonNegativeNumber(raw.perSecondDb, 'tolerances.perSecondDb'),
        perBandDb: requireNonNegativeNumber(raw.perBandDb, 'tolerances.perBandDb'),
    };
}

function parseAcousticMeasurement(raw: unknown, label: string): AcousticReferenceMeasurement {
    if (!isRecord(raw) || !Array.isArray(raw.perSecondDbfs) || !isRecord(raw.perBandDbfs)) {
        throw new Error(`${label} must be a valid AcousticReferenceMeasurement.`);
    }
    const integratedLufs =
        raw.integratedLufs === null ? null : requireFiniteNumber(raw.integratedLufs, `${label}.integratedLufs`);
    const sampleRate = requireFiniteNumber(raw.sampleRate, `${label}.sampleRate`);
    if (sampleRate <= 0) {
        throw new Error(`${label}.sampleRate must be positive.`);
    }
    return {
        durationSeconds: requireNonNegativeNumber(raw.durationSeconds, `${label}.durationSeconds`),
        sampleRate,
        integratedLufs,
        truePeakDbtp: requireFiniteNumber(raw.truePeakDbtp, `${label}.truePeakDbtp`),
        perSecondDbfs: raw.perSecondDbfs.map((v, i) => requireFiniteNumber(v, `${label}.perSecondDbfs[${i}]`)),
        perBandDbfs: {
            low: requireFiniteNumber(raw.perBandDbfs.low, `${label}.perBandDbfs.low`),
            mid: requireFiniteNumber(raw.perBandDbfs.mid, `${label}.perBandDbfs.mid`),
            high: requireFiniteNumber(raw.perBandDbfs.high, `${label}.perBandDbfs.high`),
        },
    };
}

function parseStringRecord(raw: unknown, label: string): Record<string, string> {
    if (!isRecord(raw)) {
        throw new Error(`${label} must be an object.`);
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
        out[key] = requireNonEmptyString(value, `${label}.${key}`);
    }
    return out;
}

function parseStructureSnapshot(raw: unknown, label: string): ProjectStructureSnapshot {
    if (
        !isRecord(raw) ||
        !Array.isArray(raw.tracks) ||
        !Array.isArray(raw.automationLanes) ||
        !Array.isArray(raw.takeLanes) ||
        !Array.isArray(raw.tempoEvents) ||
        !Array.isArray(raw.sidechainRoutes) ||
        !Array.isArray(raw.yeastRacks)
    ) {
        throw new Error(`${label}.structure is missing required arrays.`);
    }
    return raw as ProjectStructureSnapshot;
}

export function parseReleasesIndex(raw: unknown): VersionedSdawReleasesIndex {
    if (!isRecord(raw) || raw.schema !== RELEASES_INDEX_SCHEMA) {
        throw new Error(`Releases index schema must equal "${RELEASES_INDEX_SCHEMA}".`);
    }
    const maxReleaseBytes = requireFiniteNumber(raw.maxReleaseBytes, 'maxReleaseBytes');
    if (maxReleaseBytes <= 0) {
        throw new Error('maxReleaseBytes must be positive.');
    }
    if (!Array.isArray(raw.releases) || raw.releases.length === 0) {
        throw new Error('releases must be a non-empty array of version strings.');
    }
    const releases = raw.releases.map((entry, index) => requireNonEmptyString(entry, `releases[${index}]`));
    return { schema: RELEASES_INDEX_SCHEMA, maxReleaseBytes, releases };
}

export function parseReleaseManifest(raw: unknown): VersionedSdawReleaseManifest {
    if (!isRecord(raw) || raw.schema !== RELEASE_MANIFEST_SCHEMA) {
        throw new Error(`Release manifest schema must equal "${RELEASE_MANIFEST_SCHEMA}".`);
    }
    const version = requireNonEmptyString(raw.version, 'version');
    const soundRecordReason = requireNonEmptyString(raw.soundRecordReason, 'soundRecordReason');
    if (!isRecord(raw.render)) {
        throw new Error('render must be an object.');
    }
    const sampleRate = requireFiniteNumber(raw.render.sampleRate, 'render.sampleRate');
    if (sampleRate <= 0) {
        throw new Error('render.sampleRate must be positive.');
    }
    if (!Array.isArray(raw.projects) || raw.projects.length === 0) {
        throw new Error('projects must be a non-empty array.');
    }
    const projects: VersionedSdawProjectEntry[] = raw.projects.map((entry, index) => {
        if (!isRecord(entry)) {
            throw new Error(`projects[${index}] must be an object.`);
        }
        const id = requireNonEmptyString(entry.id, `projects[${index}].id`);
        const renderDurationBeats = requireFiniteNumber(
            entry.renderDurationBeats,
            `projects[${id}].renderDurationBeats`
        );
        if (renderDurationBeats <= 0) {
            throw new Error(`projects[${id}].renderDurationBeats must be positive.`);
        }
        return {
            id,
            file: requireNonEmptyString(entry.file, `projects[${id}].file`),
            description: requireNonEmptyString(entry.description, `projects[${id}].description`),
            renderDurationBeats,
            audioFiles: parseStringRecord(entry.audioFiles, `projects[${id}].audioFiles`),
            structure: parseStructureSnapshot(entry.structure, `projects[${id}]`),
            sound: parseAcousticMeasurement(entry.sound, `projects[${id}].sound`),
            soundReason: requireNonEmptyString(entry.soundReason, `projects[${id}].soundReason`),
        };
    });

    return {
        schema: RELEASE_MANIFEST_SCHEMA,
        version,
        soundRecordReason,
        render: { sampleRate },
        tolerances: parseTolerances(raw.tolerances),
        projects,
    };
}

export function measureReleaseDirectoryBytes(releaseDir: string): number {
    let total = 0;
    for (const entry of readdirSync(releaseDir)) {
        const fullPath = join(releaseDir, entry);
        const stat = lstatSync(fullPath);
        if (stat.isSymbolicLink()) {
            throw new Error(`Release fixture directory must not contain symlinks: ${fullPath}`);
        }
        total += stat.isDirectory() ? measureReleaseDirectoryBytes(fullPath) : stat.size;
    }
    return total;
}

const NUMERIC_EPSILON = 1e-6;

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
        const p = `${prefix}.devices[${index}]`;
        diffScalar(diffs, `${p}.id`, act.id, exp.id);
        diffScalar(diffs, `${p}.type`, act.type, exp.type);
        diffScalar(diffs, `${p}.bypassed`, act.bypassed, exp.bypassed);
        const keys = [...new Set([...Object.keys(act.parameterValues), ...Object.keys(exp.parameterValues)])].sort();
        for (const key of keys) {
            diffScalar(diffs, `${p}.parameterValues.${key}`, act.parameterValues[key], exp.parameterValues[key]);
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
        const p = `tracks[${index}](${exp.id})`;
        diffScalar(diffs, `${p}.id`, act.id, exp.id);
        diffScalar(diffs, `${p}.name`, act.name, exp.name);
        diffScalar(diffs, `${p}.kind`, act.kind, exp.kind);
        diffNumber(diffs, `${p}.gain`, act.gain, exp.gain);
        diffNumber(diffs, `${p}.pan`, act.pan, exp.pan);
        diffScalar(diffs, `${p}.muted`, act.muted, exp.muted);
        diffScalar(diffs, `${p}.outputId`, act.outputId, exp.outputId);
        if (act.clips.length !== exp.clips.length) {
            diffs.push(`${p}.clips.length: actual=${act.clips.length} expected=${exp.clips.length}`);
        } else {
            for (let c = 0; c < exp.clips.length; c++) {
                const ac = act.clips[c]!;
                const ec = exp.clips[c]!;
                diffScalar(diffs, `${p}.clips[${c}].id`, ac.id, ec.id);
                diffScalar(diffs, `${p}.clips[${c}].type`, ac.type, ec.type);
                diffNumber(diffs, `${p}.clips[${c}].startBeat`, ac.startBeat, ec.startBeat);
                diffNumber(diffs, `${p}.clips[${c}].endBeat`, ac.endBeat, ec.endBeat);
                diffNumber(diffs, `${p}.clips[${c}].fadeInBeats`, ac.fadeInBeats, ec.fadeInBeats);
                diffNumber(diffs, `${p}.clips[${c}].fadeOutBeats`, ac.fadeOutBeats, ec.fadeOutBeats);
                diffScalar(diffs, `${p}.clips[${c}].audioBufferId`, ac.audioBufferId, ec.audioBufferId);
            }
        }
        compareDevices(diffs, p, act.devices, exp.devices);
        if (act.sends.length !== exp.sends.length) {
            diffs.push(`${p}.sends.length: actual=${act.sends.length} expected=${exp.sends.length}`);
        } else {
            for (let s = 0; s < exp.sends.length; s++) {
                const as = act.sends[s]!;
                const es = exp.sends[s]!;
                diffScalar(diffs, `${p}.sends[${s}].busId`, as.busId, es.busId);
                diffNumber(diffs, `${p}.sends[${s}].gain`, as.gain, es.gain);
                diffScalar(diffs, `${p}.sends[${s}].preFader`, as.preFader, es.preFader);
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

    if (actual.automationLanes.length !== expected.automationLanes.length) {
        const aLen = actual.automationLanes.length;
        const eLen = expected.automationLanes.length;
        diffs.push(`automationLanes.length: actual=${aLen} expected=${eLen}`);
    } else {
        for (let i = 0; i < expected.automationLanes.length; i++) {
            const a = actual.automationLanes[i]!;
            const e = expected.automationLanes[i]!;
            const p = `automationLanes[${i}]`;
            diffScalar(diffs, `${p}.trackId`, a.trackId, e.trackId);
            diffScalar(diffs, `${p}.parameterId`, a.parameterId, e.parameterId);
            diffScalar(diffs, `${p}.enabled`, a.enabled, e.enabled);
            if (a.points.length !== e.points.length) {
                diffs.push(`${p}.points.length: actual=${a.points.length} expected=${e.points.length}`);
            } else {
                for (let j = 0; j < e.points.length; j++) {
                    diffNumber(diffs, `${p}.points[${j}].beat`, a.points[j]!.beat, e.points[j]!.beat);
                    diffNumber(diffs, `${p}.points[${j}].value`, a.points[j]!.value, e.points[j]!.value);
                }
            }
        }
    }

    if (actual.takeLanes.length !== expected.takeLanes.length) {
        diffs.push(`takeLanes.length: actual=${actual.takeLanes.length} expected=${expected.takeLanes.length}`);
    } else {
        for (let i = 0; i < expected.takeLanes.length; i++) {
            const a = actual.takeLanes[i]!;
            const e = expected.takeLanes[i]!;
            diffScalar(diffs, `takeLanes[${i}].trackId`, a.trackId, e.trackId);
            diffNumber(diffs, `takeLanes[${i}].laneCount`, a.laneCount, e.laneCount);
            diffNumber(diffs, `takeLanes[${i}].compRegionCount`, a.compRegionCount, e.compRegionCount);
        }
    }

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
            const a = actual.sidechainRoutes[i]!;
            const e = expected.sidechainRoutes[i]!;
            diffScalar(diffs, `sidechainRoutes[${i}].sourceTrackId`, a.sourceTrackId, e.sourceTrackId);
            diffScalar(diffs, `sidechainRoutes[${i}].targetTrackId`, a.targetTrackId, e.targetTrackId);
            diffScalar(diffs, `sidechainRoutes[${i}].targetDeviceId`, a.targetDeviceId, e.targetDeviceId);
        }
    }

    if (actual.yeastRacks.length !== expected.yeastRacks.length) {
        diffs.push(`yeastRacks.length: actual=${actual.yeastRacks.length} expected=${expected.yeastRacks.length}`);
    } else {
        for (let i = 0; i < expected.yeastRacks.length; i++) {
            const a = actual.yeastRacks[i]!;
            const e = expected.yeastRacks[i]!;
            diffScalar(diffs, `yeastRacks[${i}].deviceId`, a.deviceId, e.deviceId);
            if (a.processorTypes.length !== e.processorTypes.length) {
                diffs.push(
                    `yeastRacks[${i}].processorTypes.length: ` +
                        `actual=${a.processorTypes.length} expected=${e.processorTypes.length}`
                );
            } else {
                for (let j = 0; j < e.processorTypes.length; j++) {
                    diffScalar(
                        diffs,
                        `yeastRacks[${i}].processorTypes[${j}]`,
                        a.processorTypes[j],
                        e.processorTypes[j]
                    );
                }
            }
        }
    }

    return diffs;
}
