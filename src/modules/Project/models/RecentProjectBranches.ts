export const RECENT_PROJECT_BRANCHES_KEY_PREFIX = 'sourdaw:project-branches:';

export const RECENT_PROJECT_BRANCHES_FORMAT_VERSION = 1 as const;

export const MAX_RECENT_PROJECT_BRANCHES_BYTES = 64 * 1024 * 1024;

export function getRecentProjectBranchesKey(recentKey: string): string {
    return `${RECENT_PROJECT_BRANCHES_KEY_PREFIX}${recentKey}`;
}

export type StoredRecentProjectBranchesV1 = {
    readonly formatVersion: 1;
    readonly projectId: string;
    readonly updatedAt: number;
    readonly sdaw: Uint8Array;
    readonly branchState: unknown;
};

export type ParseRecentProjectBranchesResult =
    | { status: 'none' }
    | { status: 'ok'; record: StoredRecentProjectBranchesV1 }
    | { status: 'too-new'; version: number }
    | { status: 'invalid'; reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value) as unknown;
    return (
        prototype === Object.prototype ||
        prototype === null ||
        Object.prototype.toString.call(value) === '[object Object]'
    );
}

function toUint8Array(value: unknown): Uint8Array | null {
    if (value instanceof Uint8Array) {
        return value;
    }
    if (ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]') {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    return null;
}

function parseFormatVersion(
    formatVersion: unknown
): { status: 'ok' } | { status: 'too-new'; version: number } | { status: 'invalid'; reason: string } {
    if (typeof formatVersion !== 'number' || !Number.isInteger(formatVersion) || formatVersion < 1) {
        return { status: 'invalid', reason: 'Invalid formatVersion' };
    }
    if (formatVersion > RECENT_PROJECT_BRANCHES_FORMAT_VERSION) {
        return { status: 'too-new', version: formatVersion };
    }
    if (formatVersion !== RECENT_PROJECT_BRANCHES_FORMAT_VERSION) {
        return { status: 'invalid', reason: 'Unsupported formatVersion' };
    }
    return { status: 'ok' };
}

function validateBranchBundlePayload(
    raw: Record<string, unknown>
): { status: 'ok'; record: StoredRecentProjectBranchesV1 } | { status: 'invalid'; reason: string } {
    const { projectId, updatedAt, sdaw, branchState } = raw;
    if (typeof projectId !== 'string' || projectId.length === 0) {
        return { status: 'invalid', reason: 'Invalid projectId' };
    }
    if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) {
        return { status: 'invalid', reason: 'Invalid updatedAt' };
    }
    const normalizedSdaw = toUint8Array(sdaw);
    if (normalizedSdaw === null) {
        return { status: 'invalid', reason: 'Invalid sdaw payload' };
    }
    if (normalizedSdaw.byteLength === 0 || normalizedSdaw.byteLength > MAX_RECENT_PROJECT_BRANCHES_BYTES) {
        return { status: 'invalid', reason: 'sdaw payload size out of bounds' };
    }
    if (!isPlainObject(branchState)) {
        return { status: 'invalid', reason: 'Invalid branchState' };
    }
    return {
        status: 'ok',
        record: {
            formatVersion: RECENT_PROJECT_BRANCHES_FORMAT_VERSION,
            projectId,
            updatedAt,
            sdaw: normalizedSdaw,
            branchState,
        },
    };
}

export function parseRecentProjectBranches(raw: unknown): ParseRecentProjectBranchesResult {
    if (raw === null || raw === undefined) {
        return { status: 'none' };
    }
    if (!isPlainObject(raw)) {
        return { status: 'invalid', reason: 'Branch bundle must be a plain object' };
    }
    const version = parseFormatVersion(raw.formatVersion);
    if (version.status !== 'ok') {
        return version;
    }
    return validateBranchBundlePayload(raw);
}
