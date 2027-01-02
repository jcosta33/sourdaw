import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { type AcousticReferenceMeasurement, type AcousticTolerances } from './bandLoudnessMetrics';
import { isRecord } from './dsp';
import {
    compareProjectStructure,
    parseStructureSnapshot,
    type ProjectStructureSnapshot,
} from './versionedSdawStructure';

export const RELEASES_INDEX_SCHEMA = 'sourdaw.versioned-sdaw-releases/v1' as const;
export const RELEASE_MANIFEST_SCHEMA = 'sourdaw.versioned-sdaw-release/v1' as const;
export const DEFAULT_MAX_RELEASE_BYTES = 5 * 1024 * 1024;

export type {
    AutomationLaneStructureSnapshot,
    ClipStructureSnapshot,
    CompRegionStructureSnapshot,
    DeviceStructureSnapshot,
    ModulationMappingSnapshot,
    ModulationStructureSnapshot,
    ProjectStructureSnapshot,
    SendStructureSnapshot,
    SidechainRouteStructureSnapshot,
    TakeLaneStructureSnapshot,
    TempoEventStructureSnapshot,
    TrackStructureSnapshot,
    YeastRackStructureSnapshot,
} from './versionedSdawStructure';

export { compareProjectStructure };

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

function requireSafeRelativePath(value: unknown, label: string): string {
    const path = requireNonEmptyString(value, label);
    if (path.startsWith('/') || path.includes('\\')) {
        throw new Error(`${label} must be a forward-slash relative path without leading slash: ${path}`);
    }
    const segments = path.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
        throw new Error(`${label} must not contain traversal or empty segments: ${path}`);
    }
    return path;
}

function requireFiniteNumber(value: unknown, label: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new TypeError(`${label} must be a finite number.`);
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

function parseAudioFilesRecord(raw: unknown, label: string): Record<string, string> {
    if (!isRecord(raw)) {
        throw new Error(`${label} must be an object.`);
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
        out[key] = requireSafeRelativePath(value, `${label}.${key}`);
    }
    return out;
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
    const seen = new Set<string>();
    const releases = raw.releases.map((entry, index) => {
        const version = requireSafeRelativePath(entry, `releases[${index}]`);
        if (seen.has(version)) {
            throw new Error(`Duplicate release version in releases index: ${version}`);
        }
        seen.add(version);
        return version;
    });
    return { schema: RELEASES_INDEX_SCHEMA, maxReleaseBytes, releases };
}

function parseProjectEntry(entry: unknown, index: number, seenIds: Set<string>): VersionedSdawProjectEntry {
    if (!isRecord(entry)) {
        throw new Error(`projects[${index}] must be an object.`);
    }
    const id = requireNonEmptyString(entry.id, `projects[${index}].id`);
    if (seenIds.has(id)) {
        throw new Error(`Duplicate project id in release manifest: ${id}`);
    }
    seenIds.add(id);
    const renderDurationBeats = requireFiniteNumber(entry.renderDurationBeats, `projects[${id}].renderDurationBeats`);
    if (renderDurationBeats <= 0) {
        throw new Error(`projects[${id}].renderDurationBeats must be positive.`);
    }
    return {
        id,
        file: requireSafeRelativePath(entry.file, `projects[${id}].file`),
        description: requireNonEmptyString(entry.description, `projects[${id}].description`),
        renderDurationBeats,
        audioFiles: parseAudioFilesRecord(entry.audioFiles, `projects[${id}].audioFiles`),
        structure: parseStructureSnapshot(entry.structure, `projects[${id}]`),
        sound: parseAcousticMeasurement(entry.sound, `projects[${id}].sound`),
        soundReason: requireNonEmptyString(entry.soundReason, `projects[${id}].soundReason`),
    };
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
    const seenIds = new Set<string>();
    const projects = raw.projects.map((entry, index) => parseProjectEntry(entry, index, seenIds));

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

export function assertReleaseDirectoryWithinBudget(releaseDir: string, maxReleaseBytes: number): number {
    const bytes = measureReleaseDirectoryBytes(releaseDir);
    if (bytes > maxReleaseBytes) {
        throw new Error(`Release directory ${releaseDir} exceeds ${maxReleaseBytes} bytes (${bytes} bytes).`);
    }
    return bytes;
}
