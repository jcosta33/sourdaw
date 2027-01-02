import { loadStoredRootDocument } from './loadStoredRootDocument';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Inspect whether IndexedDB currently holds a usable stored browser CRDT copy for `projectId`.
 */
export async function inspectStoredProjectCopy(
    projectId: string,
    options?: { maxSupportedDocumentVersion?: number }
): Promise<{ status: 'unavailable' } | { status: 'usable'; projectName: string }> {
    const stored = await loadStoredRootDocument(projectId, options?.maxSupportedDocumentVersion);
    if (stored.status !== 'ok') {
        return { status: 'unavailable' };
    }
    const metaName = isRecord(stored.doc.projectMeta) ? stored.doc.projectMeta.name : undefined;
    const projectName =
        typeof metaName === 'string' && metaName.trim().length > 0 ? metaName.trim() : 'Untitled Project';
    return { status: 'usable', projectName };
}
