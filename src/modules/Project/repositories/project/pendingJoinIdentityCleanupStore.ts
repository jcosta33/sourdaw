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

export async function readPendingJoinIdentityCleanup(
    key: string,
    openedProjectId: string | undefined
): Promise<PendingJoinIdentityCleanup | null> {
    const raw = await storageSupport.readIndexedDbOrThrow(recordKey(key, openedProjectId));
    if (raw === null) {
        return null;
    }

    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || !('version' in parsed) || parsed.version !== VERSION) {
        throw new Error('Pending join identity cleanup has an unsupported format');
    }

    const storedKey = 'key' in parsed ? parsed.key : undefined;
    const storedOpenedProjectId =
        'openedProjectId' in parsed ? optionalString(parsed.openedProjectId, 'opened project') : undefined;
    if (storedKey !== key || storedOpenedProjectId !== openedProjectId) {
        throw new Error('Pending join identity cleanup does not name the expected project');
    }

    const keptCopyKey =
        'keptCopyKey' in parsed && parsed.keptCopyKey !== null ? optionalString(parsed.keptCopyKey, 'kept copy') : null;
    return {
        key,
        openedProjectId,
        staleProjectId: 'staleProjectId' in parsed ? optionalString(parsed.staleProjectId, 'stale project') : undefined,
        keptCopyKey,
    };
}

export async function writePendingJoinIdentityCleanup(pending: PendingJoinIdentityCleanup): Promise<void> {
    await storageSupport.putIndexedDb(
        recordKey(pending.key, pending.openedProjectId),
        JSON.stringify({ version: VERSION, ...pending })
    );
}

export async function removePendingJoinIdentityCleanup(
    key: string,
    openedProjectId: string | undefined
): Promise<void> {
    await storageSupport.deleteIndexedDb(recordKey(key, openedProjectId));
}
