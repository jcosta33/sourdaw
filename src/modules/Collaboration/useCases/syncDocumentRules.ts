import { type Doc, type Heads, type Patch, change, diff, getConflicts, getHeads } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { sanitizeIncomingCrdtDocument, DOC_PREFIX_ROOT } from '#/modules/CrdtDocument/useCases';
import { readSettledProjectId, type SettledProjectIdentity } from '#/modules/Project/stores';

/**
 * Top-level slot of the root document that backs the action-replay capability
 * table. `actionHistoryStore` is built with
 * `createAutomergeStorage(DOC_PREFIX_ROOT, 'actionHistory')`, and
 * `createAutomergeStorage` writes each slot as a top-level document key — so no
 * other document and no other slot can invalidate a replay capability.
 */
const ACTION_HISTORY_SLOT = 'actionHistory';

/**
 * Why sanitation gets retried at all.
 *
 * Sanitation failure is a property of the *moment*, not of the content.
 * `sanitizeIncomingCrdtDocument` can only throw out of Automerge's `save`,
 * `load` and `change`: the shape check it wraps,
 * `sanitize_action_history_state`, contains no `throw` at all and returns a
 * value for every hostile shape it is handed. So what fails here is a wasm
 * allocation during a full serialize-plus-deserialize of the entire project
 * document — a fault whose likelihood rises with project size and memory
 * pressure, and which the same bytes can survive on a later try. Closing the
 * channel on the first one let one allocation spike cost a peer for the rest
 * of the session.
 *
 * Attempts per delivery: the merged document is already in hand, so the
 * cheapest retry is right here. `save()` claims a buffer the size of the
 * whole document; when that claim fails the partial work is released, so a
 * second attempt runs against a heap the first one just freed. A third
 * against the same bytes in the same tick buys nothing, so two.
 */
const SANITATION_ATTEMPTS_PER_DELIVERY = 2;

function haveSameHeads(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    const sorted_left = [...left].sort();
    const sorted_right = [...right].sort();
    return sorted_left.every((hash, index) => hash === sorted_right[index]);
}

type SanitationResult = { status: 'sanitized'; document: Doc<unknown> } | { status: 'failed'; error: unknown };

function sanitizeWithRetries(document: Doc<unknown>): SanitationResult {
    // A failed `sanitizeIncomingCrdtDocument` leaves `document` untouched —
    // it throws out of `save`, out of `load`, or out of a `change` against
    // the freshly loaded copy — so the merged document in hand is still
    // the right input for a second attempt.
    let failure: unknown = null;
    for (let attempt = 0; attempt < SANITATION_ATTEMPTS_PER_DELIVERY; attempt++) {
        try {
            return { status: 'sanitized', document: sanitizeIncomingCrdtDocument(document) };
        } catch (error) {
            failure = error;
        }
    }
    return { status: 'failed', error: failure };
}

type TouchesActionHistoryInput = {
    docId: string;
    beforeHeads: Heads;
    syncedDoc: Doc<unknown>;
};

/**
 * CC-3 — how much replay authority a received sync is allowed to invalidate.
 *
 * The previous behaviour cleared every capability and tombstone on every
 * inbound message, so a peer's unrelated edit (or an empty sync round) made
 * every history-panel revert inert for the rest of the session. Replay
 * authority can only be affected by a change to the root document's
 * `actionHistory` slot, so that is the only thing worth reacting to.
 */
function touchesActionHistory({ docId, beforeHeads, syncedDoc }: TouchesActionHistoryInput): boolean {
    if (docId !== DOC_PREFIX_ROOT) {
        return false;
    }

    const after_heads = getHeads(syncedDoc);
    if (haveSameHeads(beforeHeads, after_heads)) {
        // A no-op sync round moved nothing.
        return false;
    }

    let patches: Patch[];
    try {
        patches = diff(syncedDoc, beforeHeads, after_heads);
    } catch (error) {
        // The document cannot span both head sets (a peer replaced the
        // lineage wholesale). No slot evidence is available, so reconcile
        // conservatively against whatever history the sync leaves behind.
        logger.warn('[AutomergeSync] Could not diff a received root sync; reconciling all replay entries', error);
        return true;
    }

    return patches.some((patch) => patch.path[0] === ACTION_HISTORY_SLOT);
}

function protectProjectIdentity(document: Doc<unknown>, identity: SettledProjectIdentity | undefined): Doc<unknown> {
    if (!identity) {
        return document;
    }
    const projectMeta = (document as Doc<Record<string, unknown>>).projectMeta;
    if (readSettledProjectId(projectMeta) === identity.projectId) {
        return document;
    }
    return change(document as Doc<Record<string, unknown>>, 'Preserve host project identity', (draft) => {
        const current = draft.projectMeta;
        if (typeof current === 'object' && current !== null && !Array.isArray(current)) {
            (current as Record<string, unknown>).projectId = identity.projectId;
            delete (current as Record<string, unknown>).identityMigrationPending;
        } else {
            draft.projectMeta = { projectId: identity.projectId };
        }
    });
}

/** Every project ID the root holds, including the ones that lost a concurrent write. */
function readProjectIdValues(document: Doc<unknown>): Set<string> {
    const root = document as Doc<Record<string, unknown>>;
    const winner = root.projectMeta;
    const values = new Set<string>();
    for (const projectMeta of [winner, ...Object.values(getConflicts(root, 'projectMeta') ?? {})]) {
        if (typeof projectMeta !== 'object' || projectMeta === null) {
            continue;
        }
        const projectId = (projectMeta as Record<string, unknown>).projectId;
        if (typeof projectId === 'string') {
            values.add(projectId);
        }
    }
    if (typeof winner === 'object' && winner !== null) {
        const conflicts = getConflicts(winner as Doc<Record<string, unknown>>, 'projectId') ?? {};
        for (const projectId of Object.values(conflicts)) {
            if (typeof projectId === 'string') {
                values.add(projectId);
            }
        }
    }
    return values;
}

/**
 * Whether a delivery adds a project ID this node's project has never held.
 * Two projects can share their first change — a duplicate, or two built from
 * one document — and still be different songs.
 */
function bringsAnotherProjectId(
    before: Doc<unknown>,
    after: Doc<unknown>,
    identity: SettledProjectIdentity | undefined
): boolean {
    if (!identity) {
        return false;
    }
    const held = readProjectIdValues(before);
    if (held.size === 0) {
        return false;
    }
    held.add(identity.projectId);
    return [...readProjectIdValues(after)].some((projectId) => !held.has(projectId));
}

export const syncDocumentRules = {
    bringsAnotherProjectId,
    haveSameHeads,
    protectProjectIdentity,
    sanitizeWithRetries,
    touchesActionHistory,
};
