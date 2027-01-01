import { storageSupport } from './storageSupport';

export type PendingJoinIdentityCleanup = {
    key: string;
    openedProjectId: string | undefined;
    /** Absent when only the stale Recent owner needs clearing. */
    staleProjectId: string | undefined;
    /** Null when the kept version already held the opened project's content. */
    keptCopyKey: string | null;
};

const PREFIX = 'sourdaw:join-identity-cleanup:';
const VERSION = 1;

function recordKey(key: string, openedProjectId: string | undefined): string {
    return `${PREFIX}${openedProjectId ?? ''}:${key}`;
}

function optionalString(value: unknown, field: string): string | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`Pending join identity cleanup has an invalid ${field}`);
    }
    return value;
}

function isCleanupEnvelope(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && 'version' in value && value.version === VERSION;
}

function readStoredOpenedProjectId(record: Record<string, unknown>): string | undefined {
    if (!('openedProjectId' in record)) {
        return undefined;
    }
    return optionalString(record.openedProjectId, 'opened project');
}

function readStoredKeptCopyKey(record: Record<string, unknown>): string | null {
    if (!('keptCopyKey' in record) || record.keptCopyKey === null) {
        return null;
    }
    const keptCopyKey = optionalString(record.keptCopyKey, 'kept copy');
    if (keptCopyKey === undefined) {
        return null;
    }
    return keptCopyKey;
}

function readStoredStaleProjectId(record: Record<string, unknown>): string | undefined {
    if (!('staleProjectId' in record)) {
        return undefined;
    }
    return optionalString(record.staleProjectId, 'stale project');
}

function assertCleanupIdentity(
    record: Record<string, unknown>,
    key: string,
    openedProjectId: string | undefined
): void {
    const storedKey = 'key' in record ? record.key : undefined;
    const storedOpenedProjectId = readStoredOpenedProjectId(record);
    if (storedKey !== key || storedOpenedProjectId !== openedProjectId) {
        throw new Error('Pending join identity cleanup does not name the expected project');
    }
}

async function readPendingJoinIdentityCleanup(
    key: string,
    openedProjectId: string | undefined
): Promise<PendingJoinIdentityCleanup | null> {
    const raw = await storageSupport.readIndexedDbOrThrow(recordKey(key, openedProjectId));
    if (raw === null) {
        return null;
    }

    const parsed: unknown = JSON.parse(raw);
    if (!isCleanupEnvelope(parsed)) {
        throw new Error('Pending join identity cleanup has an unsupported format');
    }
    assertCleanupIdentity(parsed, key, openedProjectId);

    const keptCopyKey = readStoredKeptCopyKey(parsed);
    const staleProjectId = readStoredStaleProjectId(parsed);
    return {
        key,
        openedProjectId,
        staleProjectId,
        keptCopyKey,
    };
}

async function writePendingJoinIdentityCleanup(pending: PendingJoinIdentityCleanup): Promise<void> {
    await storageSupport.putIndexedDb(
        recordKey(pending.key, pending.openedProjectId),
        JSON.stringify({ version: VERSION, ...pending })
    );
}

async function removePendingJoinIdentityCleanup(key: string, openedProjectId: string | undefined): Promise<void> {
    await storageSupport.deleteIndexedDb(recordKey(key, openedProjectId));
}

export const pendingJoinIdentityCleanupStore = {
    read: readPendingJoinIdentityCleanup,
    write: writePendingJoinIdentityCleanup,
    remove: removePendingJoinIdentityCleanup,
};
