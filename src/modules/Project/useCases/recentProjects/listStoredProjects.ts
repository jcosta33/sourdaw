import { checkProjectDataVersion, isCanonicalProjectId, NAMED_PROJECT_KEY_PREFIX } from '../../models/ProjectData';
import { listRawNamedProjectRecords } from '../../repositories/project/listRawNamedProjectRecords';
import { isHydratableProjectData } from '../projectPersistence/helpers/isHydratableProjectData';
import { normalizeLegacyProjectData } from '../projectPersistence/helpers/normalizeLegacyProjectData';

export type ReadableStoredProjectEntry = {
    readonly status: 'readable';
    readonly key: string;
    readonly name: string;
    readonly updatedAt: number;
    readonly createdAt: number;
    readonly projectId?: string;
};

export type NewerVersionStoredProjectEntry = {
    readonly status: 'newer-version';
    readonly key: string;
    readonly label: string;
};

export type UnreadableStoredProjectEntry = {
    readonly status: 'unreadable';
    readonly key: string;
    readonly label: string;
};

export type StoredProjectEntry =
    | ReadableStoredProjectEntry
    | NewerVersionStoredProjectEntry
    | UnreadableStoredProjectEntry;

function buildUnreadableLabel(key: string): string {
    const suffix = key.slice(NAMED_PROJECT_KEY_PREFIX.length);
    return suffix.length > 0 ? suffix : key;
}

function parseNumericSuffix(key: string): number | null {
    const suffix = key.slice(NAMED_PROJECT_KEY_PREFIX.length).trim();
    if (suffix.length === 0) {
        return null;
    }
    const parsed = Number(suffix);
    return Number.isFinite(parsed) ? parsed : null;
}

function compareDesc(a: string, b: string): number {
    if (a === b) {
        return 0;
    }
    return b > a ? 1 : -1;
}

function compareReadableProjects(a: ReadableStoredProjectEntry, b: ReadableStoredProjectEntry): number {
    if (a.updatedAt !== b.updatedAt) {
        return b.updatedAt - a.updatedAt;
    }
    if (a.createdAt !== b.createdAt) {
        return b.createdAt - a.createdAt;
    }
    return compareDesc(a.key, b.key);
}

const ENTRY_STATUS_ORDER: Record<StoredProjectEntry['status'], number> = {
    readable: 0,
    'newer-version': 1,
    unreadable: 2,
};

function compareKeyedFallbackEntries(
    a: NewerVersionStoredProjectEntry | UnreadableStoredProjectEntry,
    b: NewerVersionStoredProjectEntry | UnreadableStoredProjectEntry
): number {
    const aNum = parseNumericSuffix(a.key);
    const bNum = parseNumericSuffix(b.key);
    if (aNum !== null && bNum !== null && aNum !== bNum) {
        return bNum - aNum;
    }
    if (aNum !== null && bNum === null) {
        return -1;
    }
    if (aNum === null && bNum !== null) {
        return 1;
    }
    return compareDesc(a.key, b.key);
}

function compareStoredProjects(a: StoredProjectEntry, b: StoredProjectEntry): number {
    if (a.status !== b.status) {
        return ENTRY_STATUS_ORDER[a.status] - ENTRY_STATUS_ORDER[b.status];
    }
    if (a.status === 'readable' && b.status === 'readable') {
        return compareReadableProjects(a, b);
    }
    if (a.status !== 'readable' && b.status !== 'readable') {
        return compareKeyedFallbackEntries(a, b);
    }
    return 0;
}

function readNewerVersionLabel(parsed: unknown, key: string): string {
    if (typeof parsed === 'object' && parsed !== null && 'meta' in parsed) {
        const meta = parsed.meta;
        if (typeof meta === 'object' && meta !== null && 'name' in meta && typeof meta.name === 'string') {
            const trimmed = meta.name.trim();
            if (trimmed.length > 0) {
                return trimmed;
            }
        }
    }
    return buildUnreadableLabel(key);
}

function readRawProjectId(parsed: unknown): string | undefined {
    if (typeof parsed !== 'object' || parsed === null || !('meta' in parsed)) {
        return undefined;
    }
    const meta = parsed.meta;
    if (typeof meta !== 'object' || meta === null || !('projectId' in meta)) {
        return undefined;
    }
    return isCanonicalProjectId(meta.projectId) ? meta.projectId : undefined;
}

function toStoredProjectEntry(key: string, value: unknown): StoredProjectEntry {
    if (typeof value !== 'string') {
        return { status: 'unreadable', key, label: buildUnreadableLabel(key) };
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch {
        return { status: 'unreadable', key, label: buildUnreadableLabel(key) };
    }

    if (checkProjectDataVersion(parsed).status === 'too-new') {
        return { status: 'newer-version', key, label: readNewerVersionLabel(parsed, key) };
    }

    let rawProjectId: string | undefined;
    let data: unknown;
    try {
        // Read projectId before migration so legacy v1 records never receive a fresh random UUID on every list read.
        rawProjectId = readRawProjectId(parsed);
        data = normalizeLegacyProjectData(parsed);
    } catch {
        return { status: 'unreadable', key, label: buildUnreadableLabel(key) };
    }

    if (!isHydratableProjectData(data)) {
        return { status: 'unreadable', key, label: buildUnreadableLabel(key) };
    }

    const name = data.meta.name.trim().length > 0 ? data.meta.name : 'Untitled Project';
    const entry: ReadableStoredProjectEntry = {
        status: 'readable',
        key,
        name,
        updatedAt: data.meta.updatedAt,
        createdAt: data.meta.createdAt,
    };
    if (rawProjectId !== undefined) {
        return { ...entry, projectId: rawProjectId };
    }
    return entry;
}

/** Lists every named project record in IndexedDB, newest first, marking corrupt entries as unreadable. */
export async function listStoredProjects(): Promise<readonly StoredProjectEntry[]> {
    const records = await listRawNamedProjectRecords();
    return records.map((record) => toStoredProjectEntry(record.key, record.value)).sort(compareStoredProjects);
}
