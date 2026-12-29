import { logger } from '#/infra/logger/appLogger';

import { advanceRuntimeDiscontinuityEpoch, retirePreviewBindings } from './yeastRuntimeContinuity';
import { collectActiveOutputNotes } from './yeastRuntimeOutputNotes';
import { clearAppliedProjection } from './yeastRuntimeProjection';
import { YEAST_RUNTIME_SESSION_VERSION, yeastRuntimeSession as session } from './yeastRuntimeSession';

/**
 * Retained pre-v9 sessions either use the pitch-only host note-off contract,
 * predate the preview sidecar listener, or deliver preview inline with scheduler
 * replies. A same-version HMR evaluation also owns fresh listener closures, so
 * revoke any retained Worker generation instead of leaving it bound to the old
 * module's preview tap.
 */
function migrateRetainedYeastRuntimeSession(): void {
    const isCurrentVersion = session.version === YEAST_RUNTIME_SESSION_VERSION;
    const retainedRuntimeNeedsRebind = isCurrentVersion && (session.node !== null || session.nodePromise !== null);
    if (isCurrentVersion && !retainedRuntimeNeedsRebind) {
        return;
    }

    const staleNode = session.node;
    const retainedRuntimeMayOwnOutput = session.context !== null || session.nodePromise !== null || staleNode !== null;
    const pendingNotesOff = collectActiveOutputNotes(session.generation);
    const hadActiveOutputNotes = pendingNotesOff.length > 0;
    advanceRuntimeDiscontinuityEpoch();
    retirePreviewBindings(staleNode);
    session.version = YEAST_RUNTIME_SESSION_VERSION;
    if (Number.isSafeInteger(session.generation) && session.generation < Number.MAX_SAFE_INTEGER) {
        session.generation += 1;
    } else {
        session.generation = 1;
    }
    session.context = null;
    session.node = null;
    session.nodePromise = null;
    session.processTail = Promise.resolve();
    session.projectionRevision = 0;
    clearAppliedProjection();
    session.status = 'uninitialized';
    session.error = undefined;
    session.onNotesOff = null;
    session.pendingNotesOff = pendingNotesOff;
    session.onOutputPanic = null;
    session.pendingOutputPanic = retainedRuntimeMayOwnOutput || hadActiveOutputNotes;
    session.pendingAllNotesOff = null;
    session.activeOutputNotes = new Map();
    session.activeOutputVoiceCount = 0;
    if (staleNode) {
        try {
            staleNode.destroy();
        } catch (error: unknown) {
            logger.warn('[Yeast] Stale HMR runtime destroy failed:', error);
        }
    }
}

export { migrateRetainedYeastRuntimeSession };
