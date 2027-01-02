import { type Heads } from '@automerge/automerge';

import { DOC_PREFIX_ROOT } from '../models/CrdtDocumentTypes';
import { automergeRepository } from '../repositories/automergeRepository';
import { readChangesSinceHeads } from '../repositories/readChangesSinceHeads';
import { retainsActiveFrontier } from '../repositories/retainsActiveFrontier';

import { captureDurableDocumentWitness } from './captureDurableDocumentWitness';
import { captureProjectRevision } from './captureProjectRevision';

type CapturedDocumentRevision = {
    docId: string;
    heads: string[];
};

type CapturedProjectRevision = {
    documentIdentityEpoch: number;
    mutationEpoch: number;
    documents: CapturedDocumentRevision[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MAX_DURABLE_WITNESS_LENGTH = 16_384;
const HEAD_PATTERN = /^[0-9a-f]{64}$/u;

function parseCapturedDocuments(value: unknown): CapturedDocumentRevision[] | null {
    if (!Array.isArray(value)) {
        return null;
    }
    const documents: CapturedDocumentRevision[] = [];
    for (const candidate of value) {
        if (!isRecord(candidate) || typeof candidate.docId !== 'string' || !Array.isArray(candidate.heads)) {
            return null;
        }
        const heads: string[] = [];
        for (const head of candidate.heads) {
            if (typeof head !== 'string') {
                return null;
            }
            heads.push(head);
        }
        documents.push({ docId: candidate.docId, heads });
    }
    return documents;
}

function parseDurableWitness(serialized: string): CapturedDocumentRevision[] | null {
    if (serialized.length > MAX_DURABLE_WITNESS_LENGTH) {
        return null;
    }
    try {
        const value: unknown = JSON.parse(serialized);
        if (!isRecord(value) || Object.keys(value).length !== 1) {
            return null;
        }
        const documents = parseCapturedDocuments(value.documents);
        if (
            documents === null ||
            !documents.some(({ docId, heads }) => docId === DOC_PREFIX_ROOT && heads.length > 0) ||
            new Set(documents.map(({ docId }) => docId)).size !== documents.length ||
            documents.some(
                ({ docId, heads }) =>
                    docId.length === 0 ||
                    new Set(heads).size !== heads.length ||
                    heads.some((head) => !HEAD_PATTERN.test(head))
            )
        ) {
            return null;
        }
        return documents;
    } catch {
        return null;
    }
}

function parseCapturedProjectRevision(serialized: string): CapturedProjectRevision | null {
    try {
        const parsed: unknown = JSON.parse(serialized);
        if (!isRecord(parsed) || !Array.isArray(parsed.documents)) {
            return null;
        }
        if (
            typeof parsed.documentIdentityEpoch !== 'number' ||
            !Number.isInteger(parsed.documentIdentityEpoch) ||
            typeof parsed.mutationEpoch !== 'number' ||
            !Number.isInteger(parsed.mutationEpoch)
        ) {
            return null;
        }
        const documents = parseCapturedDocuments(parsed.documents);
        if (documents === null) {
            return null;
        }
        return {
            documentIdentityEpoch: parsed.documentIdentityEpoch,
            mutationEpoch: parsed.mutationEpoch,
            documents,
        };
    } catch {
        return null;
    }
}

function normalizeJsonValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(normalizeJsonValue);
    }
    if (!isRecord(value)) {
        return value;
    }
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(value).toSorted()) {
        normalized[key] = normalizeJsonValue(value[key]);
    }
    return normalized;
}

/** The part of the root document a comparison counts as project truth. */
type RootProjection = (document: Record<string, unknown>) => Record<string, unknown>;

function projectDocumentWithoutCommandCheckpoint(document: Record<string, unknown>): Record<string, unknown> {
    const { commandBatchIdempotency: _commandCheckpoint, ...projectDocument } = document;
    return projectDocument;
}

function readProjectedDocument(
    document: Record<string, unknown> | undefined,
    project: RootProjection
): Record<string, unknown> | null {
    if (!document) {
        return null;
    }
    const parsed: unknown = JSON.parse(JSON.stringify(document));
    return isRecord(parsed) ? project(parsed) : null;
}

function snapshotsEqual(left: unknown, right: unknown): boolean {
    return JSON.stringify(normalizeJsonValue(left)) === JSON.stringify(normalizeJsonValue(right));
}

function headsEqual(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    const sortedRight = [...right].toSorted();
    return [...left].toSorted().every((head, index) => head === sortedRight[index]);
}

function readProjectedRootAtHeads(heads: Heads, project: RootProjection): Record<string, unknown> | null {
    return readProjectedDocument(
        automergeRepository.getDocAtHeads<Record<string, unknown>>(DOC_PREFIX_ROOT, heads),
        project
    );
}

/**
 * True when every root change after `expectedHeads` left the project truth
 * `project` keeps untouched.
 *
 * Comparing the live document against the expected view is not enough on its
 * own: an edit that is reverted afterwards — tempo 120 -> 128 -> 120, or a
 * field added and deleted again — leaves those two snapshots equal on heads
 * that moved for a musician-visible reason. Compare each change against its
 * own dependency frontier so reverted and conflict-losing edits are still seen.
 * A branch need not contain every captured sibling head: comparing its isolated
 * state with the merged capture would mistake missing sibling truth for an edit.
 */
function rootAdvancedOnlyOutsideProjection(expectedHeads: Heads, project: RootProjection): boolean {
    const expectedProjection = readProjectedRootAtHeads(expectedHeads, project);
    const liveProjection = readProjectedDocument(
        automergeRepository.getDoc<Record<string, unknown>>(DOC_PREFIX_ROOT),
        project
    );
    if (!expectedProjection || !liveProjection || !snapshotsEqual(liveProjection, expectedProjection)) {
        return false;
    }
    const changes = readChangesSinceHeads(DOC_PREFIX_ROOT, expectedHeads);
    if (!changes) {
        return false;
    }
    return changes.every(({ hash, deps }) => {
        const before = readProjectedRootAtHeads(deps, project);
        const after = readProjectedRootAtHeads([hash], project);
        return before !== null && after !== null && snapshotsEqual(before, after);
    });
}

function projectRevisionMatchesLiveWithinRootProjection(expectedRevision: string, project: RootProjection): boolean {
    const expected = parseCapturedProjectRevision(expectedRevision);
    if (!expected || automergeRepository.getLastHistoryDiscardEpoch() > expected.mutationEpoch) {
        return false;
    }
    const liveRevision = captureProjectRevision();
    if (liveRevision === expectedRevision) {
        return true;
    }
    const live = parseCapturedProjectRevision(liveRevision);
    if (!live || expected.documentIdentityEpoch !== live.documentIdentityEpoch) {
        return false;
    }
    return documentRevisionsMatch(expected.documents, live.documents, (heads) =>
        rootAdvancedOnlyOutsideProjection(heads, project)
    );
}

function documentRevisionsMatch(
    expected: readonly CapturedDocumentRevision[],
    live: readonly CapturedDocumentRevision[],
    acceptsRootAdvance: (expectedHeads: Heads) => boolean
): boolean {
    if (expected.length !== live.length) {
        return false;
    }
    const liveById = new Map(live.map((document) => [document.docId, document]));
    return expected.every(({ docId, heads }) => {
        const current = liveById.get(docId);
        return (
            current !== undefined &&
            (headsEqual(heads, current.heads) || (docId === DOC_PREFIX_ROOT && acceptsRootAdvance(heads)))
        );
    });
}

function durableDocumentMatchesLiveWithinRootProjection(witness: string, project: RootProjection): boolean {
    const expected = parseDurableWitness(witness);
    if (expected === null) {
        return false;
    }
    const currentWitness = captureDurableDocumentWitness();
    if (currentWitness === witness) {
        return true;
    }
    const live = parseDurableWitness(currentWitness);
    if (live === null) {
        return false;
    }
    return documentRevisionsMatch(expected, live, (heads) => {
        const root = automergeRepository.getDoc(DOC_PREFIX_ROOT);
        return (
            root !== undefined &&
            retainsActiveFrontier(root, heads) &&
            rootAdvancedOnlyOutsideProjection(heads, project)
        );
    });
}

function rootHeadsMatchLiveWithinRootProjection(
    expectedHeads: readonly string[],
    project: RootProjection
): boolean {
    if (expectedHeads.length === 0) {
        return false;
    }
    const root = automergeRepository.getDoc(DOC_PREFIX_ROOT);
    if (root === undefined) {
        return false;
    }
    const liveHeads = automergeRepository.getHeads(DOC_PREFIX_ROOT) ?? [];
    if (headsEqual(expectedHeads, liveHeads)) {
        return true;
    }
    const heads = [...expectedHeads];
    return retainsActiveFrontier(root, heads) && rootAdvancedOnlyOutsideProjection(heads, project);
}

/**
 * True when live project truth still matches `expectedRevision` except for the
 * command-batch checkpoint slot journaled onto root after the musician-visible
 * commit. Mutation epoch and root heads may advance for that slot; any other
 * document identity or content change is a real project change.
 */
export function projectRevisionMatchesLiveIgnoringCommandCheckpoint(expectedRevision: string): boolean {
    return projectRevisionMatchesLiveWithinRootProjection(expectedRevision, projectDocumentWithoutCommandCheckpoint);
}

/**
 * The root comparison the checkpoint-tolerant matcher runs, shared with matchers that tolerate more
 * of what root records: each passes the projection of root it counts as project truth.
 */
export const rootRevisionMatching = {
    matchesLiveWithin: projectRevisionMatchesLiveWithinRootProjection,
    matchesDurableWithin: durableDocumentMatchesLiveWithinRootProjection,
    matchesRootHeadsWithin: rootHeadsMatchLiveWithinRootProjection,
    withoutCommandCheckpoint: projectDocumentWithoutCommandCheckpoint,
} as const;
