import { logger } from '#/infra/logger/appLogger';

let documentIdentityEpoch = 0;
let notificationPending = false;
const identityListeners = new Set<() => void>();

function notifyIdentityListeners(): void {
    notificationPending = false;
    for (const listener of identityListeners) {
        try {
            listener();
        } catch (error) {
            logger.warn('[CrdtDocument] Project identity listener error:', error);
        }
    }
}

/** The repository advances this only when the installed document identity changes. */
export function advanceDocumentIdentityEpoch(): void {
    documentIdentityEpoch += 1;
    if (notificationPending || identityListeners.size === 0) {
        return;
    }
    // Repository mutation accounting and its storage publisher scope finish before observers read.
    notificationPending = true;
    queueMicrotask(notifyIdentityListeners);
}

export function readDocumentIdentityEpoch(): number {
    return documentIdentityEpoch;
}

/** Observe the latest installed project identity after its synchronous publication completes. */
export function subscribeToProjectIdentityChanges(listener: () => void): () => void {
    identityListeners.add(listener);
    return () => {
        identityListeners.delete(listener);
    };
}

/** Stable across edits within the same document lineage. */
export function captureProjectIdentity(): string {
    return JSON.stringify({ documentIdentityEpoch: readDocumentIdentityEpoch() });
}
