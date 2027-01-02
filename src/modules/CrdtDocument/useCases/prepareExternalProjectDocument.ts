import { load } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import {
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
} from '#/infra/store/storage/createAutomergeStorage';
import { resetActionReplayAuthority } from '#/modules/Command/useCases';

import { createNewerDocumentVersionError } from '../errors/NewerDocumentVersionError';
import { createSdawFormatError } from '../errors/SdawFormatError';
import { type DocumentBundle } from '../models/CrdtDocumentTypes';
import { parseCrdtRootLineage } from '../models/CrdtRootLineage';
import { automergeRepository, type DecodedBundle } from '../repositories/automergeRepository';
import { branchStateAuthority, type BranchResetHandle } from '../repositories/branchStateAuthority';
import { advancePersistenceAuthority } from '../repositories/crdtPersistence/advancePersistenceAuthority';
import { compareIncrementalKeys } from '../repositories/crdtPersistence/compareIncrementalKeys';
import { concatPersistenceBytes } from '../repositories/crdtPersistence/concatPersistenceBytes';
import { loadPersistenceSnapshotFromIdb } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { type CrdtPersistenceAuthority } from '../repositories/crdtPersistence/persistenceAuthorityModel';
import { agentProjectRepairStateStore } from '../stores/agentProjectRepairStateStore';
import {
    branchStore,
    MAIN_BRANCH_DOC_ID,
    MAIN_BRANCH_ID,
    type BranchRecord,
    type BranchStoreState,
} from '../stores/branchStore';

import { beginPersistenceReplacement } from './beginPersistenceReplacement';
import { committedPersistenceAuthority } from './committedPersistenceAuthority';
import { DOC_PREFIX_ROOT } from './crdtDocumentTypes';
import { readDurablePersistenceAuthority } from './readDurablePersistenceAuthority';
import { reconcileExternalBranchState } from './reconcileExternalBranchState';
import { type CrdtProjectResetResult } from './resetCrdtProject';
import { decodeSdawFile } from './sdawFileFormat/decodeSdawFile';

type CommitExternalProjectDocumentInput = {
    onAuthorityReplaced?: () => void;
    isQuietAtSwitch?: () => boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertSupportedRootVersion(
    root: Record<string, unknown>,
    maxSupportedDocumentVersion: number | undefined
): void {
    if (root.version === undefined) {
        return;
    }
    if (typeof root.version !== 'number' || !Number.isInteger(root.version) || root.version < 1) {
        throw createSdawFormatError('Invalid project document version');
    }
    if (maxSupportedDocumentVersion !== undefined && root.version > maxSupportedDocumentVersion) {
        throw createNewerDocumentVersionError(
            `Project document version ${root.version} requires a newer version of Sourdaw`
        );
    }
}

function readProjectRoot(
    bytes: Uint8Array,
    projectId: string,
    maxSupportedDocumentVersion: number | undefined
): Record<string, unknown> {
    const root: unknown = load(bytes);
    if (!isRecord(root)) {
        throw new Error('Project directory document identity differs from its manifest');
    }
    assertSupportedRootVersion(root, maxSupportedDocumentVersion);
    if (!isRecord(root.projectMeta) || root.projectMeta.projectId !== projectId) {
        throw new Error('Project directory document identity differs from its manifest');
    }
    return root;
}

async function withdrawBegunReset(handle: BranchResetHandle): Promise<void> {
    const outcome = await branchStateAuthority.abortReset(handle);
    if (outcome !== 'aborted' && outcome !== 'superseded') {
        logger.warn(
            `[prepareExternalProjectDocument] Could not withdraw the recorded reset (${outcome}); the retry settles it.`
        );
    }
}

function isTransportActive(isQuietAtSwitch: (() => boolean) | undefined): boolean {
    return isQuietAtSwitch !== undefined && !isQuietAtSwitch();
}

function installPreparedDirectoryBundle(
    decoded: DecodedBundle,
    switchState: { installed: boolean; authorityReported: boolean },
    {
        epoch,
        old,
        branchState,
        reportAuthorityReplaced,
    }: {
        epoch: string;
        old: CrdtPersistenceAuthority;
        branchState: BranchStoreState;
        reportAuthorityReplaced: () => void;
    }
): void {
    // Drain writes owned by the outgoing repository and install the incoming
    // decoded bundle in one synchronous turn after `beginReset` so branch
    // hydrations never project a stale branch list over the replacement.
    flushAutomergeStorageWrites();
    automergeRepository.installPrepared(decoded, () => {
        switchState.installed = true;
        beginPersistenceReplacement({ epoch, old, rootLineage: branchState.activeBranchId });
        resetAutomergeStorageProjections(DOC_PREFIX_ROOT);
        agentProjectRepairStateStore.set(null);
        reportAuthorityReplaced();
        resetActionReplayAuthority();
        branchStore.set(branchState);
    });
}

function hasValidBranchRecordFields(entry: Record<string, unknown>): entry is Record<string, unknown> & {
    name: string;
    rootDocId: string;
    sourceBranchId: string | null;
    createdAt: number;
    createdFromHeads: unknown[];
    note: string;
} {
    return (
        typeof entry.name === 'string' &&
        typeof entry.rootDocId === 'string' &&
        (entry.sourceBranchId === null || typeof entry.sourceBranchId === 'string') &&
        typeof entry.createdAt === 'number' &&
        Number.isFinite(entry.createdAt) &&
        Array.isArray(entry.createdFromHeads) &&
        typeof entry.note === 'string'
    );
}

function hasValidBranchBackingDoc(branchId: string, rootDocId: string, sourceBranchId: string | null): boolean {
    if (branchId === MAIN_BRANCH_ID) {
        return sourceBranchId === null && (rootDocId === DOC_PREFIX_ROOT || rootDocId === MAIN_BRANCH_DOC_ID);
    }
    return rootDocId === `branch_${branchId}` || rootDocId === DOC_PREFIX_ROOT;
}

function parseStringArray(values: unknown[]): string[] | null {
    const result: string[] = [];
    for (const value of values) {
        if (typeof value !== 'string') {
            return null;
        }
        result.push(value);
    }
    return result;
}

function parseExternalBranchRecord(entry: unknown): BranchRecord | null {
    if (!isRecord(entry) || !hasValidBranchRecordFields(entry)) {
        return null;
    }

    const branchId = parseCrdtRootLineage(entry.branchId);
    if (!branchId) {
        return null;
    }

    const sourceBranchId = entry.sourceBranchId === null ? null : parseCrdtRootLineage(entry.sourceBranchId);
    if (entry.sourceBranchId !== null && !sourceBranchId) {
        return null;
    }

    if (!hasValidBranchBackingDoc(branchId, entry.rootDocId, sourceBranchId)) {
        return null;
    }

    const createdFromHeads = parseStringArray(entry.createdFromHeads);
    if (!createdFromHeads) {
        return null;
    }

    return {
        branchId,
        name: entry.name,
        rootDocId: entry.rootDocId,
        sourceBranchId,
        createdAt: entry.createdAt,
        createdFromHeads,
        note: entry.note,
    };
}

function parseExternalBranchList(entries: unknown[]): {
    branches: BranchRecord[];
    seenBranchIds: Set<string>;
} | null {
    const branches: BranchRecord[] = [];
    const seenBranchIds = new Set<string>();
    for (const entry of entries) {
        const parsed = parseExternalBranchRecord(entry);
        if (parsed === null || seenBranchIds.has(parsed.branchId)) {
            return null;
        }
        seenBranchIds.add(parsed.branchId);
        branches.push(parsed);
    }
    return { branches, seenBranchIds };
}

function parseExternalBranchState(value: unknown, bundle: DocumentBundle): BranchStoreState | null {
    if (!isRecord(value) || !Array.isArray(value.branches) || typeof value.activeBranchId !== 'string') {
        return null;
    }

    const parsedList = parseExternalBranchList(value.branches);
    if (parsedList === null) {
        return null;
    }

    const { branches, seenBranchIds } = parsedList;
    if (!seenBranchIds.has(MAIN_BRANCH_ID) || !seenBranchIds.has(value.activeBranchId)) {
        return null;
    }
    if (value.activeBranchId !== MAIN_BRANCH_ID && !bundle.has(MAIN_BRANCH_DOC_ID)) {
        return null;
    }

    return {
        branches,
        activeBranchId: value.activeBranchId,
    };
}

function readRootBytesFromBundle(bundle: DocumentBundle): Uint8Array | null {
    const rootBytes = bundle.get(DOC_PREFIX_ROOT);
    if (!rootBytes) {
        return null;
    }

    const incrementalPrefix = `${DOC_PREFIX_ROOT}:incremental:`;
    const incrementalKeys: string[] = [];
    for (const key of bundle.keys()) {
        if (key.startsWith(incrementalPrefix)) {
            incrementalKeys.push(key);
        }
    }
    incrementalKeys.sort(compareIncrementalKeys);

    const incrementalChunks: Uint8Array[] = [];
    for (const key of incrementalKeys) {
        const chunk = bundle.get(key);
        if (chunk) {
            incrementalChunks.push(chunk);
        }
    }
    return concatPersistenceBytes(rootBytes, incrementalChunks);
}

function readSnapshotProjectId(bundle: DocumentBundle): string | null {
    const combinedBytes = readRootBytesFromBundle(bundle);
    if (!combinedBytes) {
        return null;
    }

    let doc: unknown;
    try {
        doc = load(combinedBytes);
    } catch {
        return null;
    }

    if (!isRecord(doc) || !isRecord(doc.projectMeta) || typeof doc.projectMeta.projectId !== 'string') {
        return null;
    }
    return doc.projectMeta.projectId;
}

async function readSameProjectStoredBranchState(
    projectId: string,
    old: CrdtPersistenceAuthority
): Promise<BranchStoreState | null> {
    let snapshot;
    try {
        snapshot = await loadPersistenceSnapshotFromIdb();
    } catch {
        return null;
    }

    if (!snapshot?.bundle) {
        return null;
    }
    const { bundle } = snapshot;
    if (snapshot.authority.epoch !== old.epoch || snapshot.authority.rootLineage !== old.rootLineage) {
        return null;
    }
    if (readSnapshotProjectId(bundle) !== projectId) {
        return null;
    }

    await branchStateAuthority.whenSettled();
    if (branchStateAuthority.isListOwnedElsewhere()) {
        return null;
    }

    const stored = branchStateAuthority.readStoredState();
    if (stored === null || stored.activeBranchId !== old.rootLineage) {
        return null;
    }
    return stored;
}

async function commitExternalProjectBundle(
    bundle: DocumentBundle,
    projectId: string,
    folderBranchState: BranchStoreState | null,
    { onAuthorityReplaced, isQuietAtSwitch }: CommitExternalProjectDocumentInput = {}
): Promise<CrdtProjectResetResult> {
    // Decode before recording the durable branch reset marker so the outgoing
    // project stays untouched and branch hydrations keep its live branch list
    // while worker decoding runs.
    const decoded = await automergeRepository.prepareLoad({ bundle });
    if (!decoded) {
        throw new Error('Project directory document is empty');
    }
    if (isTransportActive(isQuietAtSwitch)) {
        return { status: 'transport-active' };
    }

    let old: CrdtPersistenceAuthority;
    try {
        old = await readDurablePersistenceAuthority();
    } catch (error) {
        logger.error(
            new Error('[prepareExternalProjectDocument] Could not read the durable persistence authority', {
                cause: error,
            })
        );
        return { status: 'refused', reason: 'authority-unavailable' };
    }

    const sameProjectStoredBranchState =
        folderBranchState === null ? await readSameProjectStoredBranchState(projectId, old) : null;
    const branchState = reconcileExternalBranchState({
        bundle,
        folderBranchState,
        sameProjectStoredBranchState,
    });

    const epoch = crypto.randomUUID();
    // The exact authority the replacement's first full save will commit:
    // the compare-and-swap claims `old`, so the record can name its
    // result before the save runs, and that is what makes a crash
    // classifiable and prevents cross-project merges.
    const target = advancePersistenceAuthority(old, epoch, branchState.activeBranchId);

    const begun = await branchStateAuthority.beginReset({ old, target, intended: branchState });
    if (begun.status === 'refused') {
        return { status: 'refused', reason: begun.reason };
    }

    if (isTransportActive(isQuietAtSwitch)) {
        await withdrawBegunReset(begun.handle);
        return { status: 'transport-active' };
    }

    const switchState = { installed: false, authorityReported: false };
    function reportAuthorityReplaced(): void {
        if (switchState.authorityReported) {
            return;
        }
        switchState.authorityReported = true;
        onAuthorityReplaced?.();
    }

    try {
        installPreparedDirectoryBundle(decoded, switchState, {
            epoch,
            old,
            branchState,
            reportAuthorityReplaced,
        });
    } catch (error) {
        if (switchState.installed) {
            reportAuthorityReplaced();
            throw error;
        }
        await withdrawBegunReset(begun.handle);
        throw error;
    }

    return {
        status: 'replaced',
        finalize: () => branchStateAuthority.finalizeReset(begun.handle, committedPersistenceAuthority()),
    };
}

/** Decode and verify external project truth before the current document can be replaced. */
export async function prepareExternalProjectDocument(
    bytes: Uint8Array,
    projectId: string,
    options?: { maxSupportedDocumentVersion?: number; branchState?: unknown }
): Promise<{
    commit: (input?: CommitExternalProjectDocumentInput) => Promise<CrdtProjectResetResult>;
    rootMediaSlots: { tracks: unknown; arrangements: unknown; loopStation?: unknown };
}> {
    const bundle = decodeSdawFile(bytes);
    if (!(await automergeRepository.validateAll({ bundle }))) {
        throw new Error('Project directory document is empty');
    }
    const rootBytes = bundle.get(DOC_PREFIX_ROOT);
    if (!rootBytes) {
        throw new Error('Project directory document has no root');
    }
    const root = readProjectRoot(rootBytes, projectId, options?.maxSupportedDocumentVersion);

    let folderBranchState: BranchStoreState | null = null;
    if (options?.branchState !== undefined) {
        folderBranchState = parseExternalBranchState(options.branchState, bundle);
        if (folderBranchState === null) {
            throw new Error('Project directory branch list is invalid');
        }
    }

    return {
        rootMediaSlots: {
            tracks: root.tracks ?? null,
            arrangements: root.arrangements ?? null,
            loopStation: root.loopStation,
        },
        commit: (input) => commitExternalProjectBundle(bundle, projectId, folderBranchState, input),
    };
}
