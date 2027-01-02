import { logger } from '#/infra/logger/appLogger';
import { prepareExternalProjectDocument } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { CURRENT_PROJECT_VERSION } from '../../models/ProjectData';
import {
    type ParseRecentProjectBranchesResult,
    type StoredRecentProjectBranchesV1,
} from '../../models/RecentProjectBranches';
import { readRecentProjectBranches } from '../../repositories/project/readRecentProjectBranches';
import { writeProjectJson } from '../../repositories/project/writeProjectJson';
import { projectStore } from '../../stores/projectStore';
import { forgetPreviousProjectFolder } from '../projectPersistence/helpers/forgetPreviousProjectFolder';
import { getNewerProjectVersionMessage } from '../projectPersistence/helpers/getNewerProjectVersionMessage';
import { type HydratableProjectData } from '../projectPersistence/helpers/isHydratableProjectData';
import { isNewerProjectVersionError } from '../projectPersistence/helpers/isNewerProjectVersionError';
import { type OutgoingProjectDisposition } from '../projectPersistence/helpers/resetCrdtProjectWithTransportStopped';
import { type ProjectLoadTransaction } from '../projectPersistence/helpers/runProjectLoadTransaction';
import { loadProject } from '../projectPersistence/loadProject';

type MultiBranchLoadOutcome = 'committed' | 'newer-version' | 'failed' | 'aborted';

type TryLoadRecentProjectBranchesInput = {
    key: string;
    data: HydratableProjectData;
    transaction: ProjectLoadTransaction;
    outgoingProject: OutgoingProjectDisposition | undefined;
    requireDurable: boolean;
    shouldProceed?: () => boolean;
};

type BranchBundleReadOutcome =
    | { status: 'none' }
    | { status: 'ok'; record: StoredRecentProjectBranchesV1 }
    | { status: 'outcome'; outcome: MultiBranchLoadOutcome };

function isTransitionSuperseded(transaction: ProjectLoadTransaction, shouldProceed?: () => boolean): boolean {
    return (
        transaction.signal.aborted || !transaction.canActivate() || (shouldProceed !== undefined && !shouldProceed())
    );
}

function isTransactionOnlySuperseded(transaction: ProjectLoadTransaction): boolean {
    return transaction.signal.aborted || !transaction.canActivate();
}

function abandonAndClassifyFailure(
    transaction: ProjectLoadTransaction,
    shouldProceed?: () => boolean
): MultiBranchLoadOutcome {
    const superseded = isTransitionSuperseded(transaction, shouldProceed);
    transaction.abandon();
    return superseded ? 'aborted' : 'failed';
}

function reportNewerBranchVersion(
    transaction: ProjectLoadTransaction,
    logMessage: string,
    shouldProceed?: () => boolean
): 'aborted' | 'newer-version' {
    const superseded = isTransitionSuperseded(transaction, shouldProceed);
    transaction.abandon();
    if (superseded) {
        return 'aborted';
    }
    logger.warn(logMessage);
    notifyUser(getNewerProjectVersionMessage(), 'error');
    return 'newer-version';
}

async function readBranchBundleForLoad(
    key: string,
    transaction: ProjectLoadTransaction,
    shouldProceed?: () => boolean
): Promise<BranchBundleReadOutcome> {
    let branchResult: ParseRecentProjectBranchesResult;
    try {
        branchResult = await readRecentProjectBranches(key);
    } catch (error) {
        logger.error(new Error('Failed to read recent project branches', { cause: error }));
        return { status: 'outcome', outcome: abandonAndClassifyFailure(transaction, shouldProceed) };
    }

    if (branchResult.status === 'none') {
        return { status: 'none' };
    }
    if (branchResult.status === 'too-new') {
        return {
            status: 'outcome',
            outcome: reportNewerBranchVersion(
                transaction,
                `Newer project branches version (${branchResult.version}) for key: ${key}`,
                shouldProceed
            ),
        };
    }
    if (branchResult.status === 'invalid') {
        logger.error(new Error(`Invalid recent project branches for key ${key}: ${branchResult.reason}`));
        return { status: 'outcome', outcome: abandonAndClassifyFailure(transaction, shouldProceed) };
    }
    return { status: 'ok', record: branchResult.record };
}

type PreparedBranchBundle =
    | { status: 'ok'; commit: Awaited<ReturnType<typeof prepareExternalProjectDocument>>['commit'] }
    | { status: 'outcome'; outcome: MultiBranchLoadOutcome };

async function prepareMultiBranchDocument(input: {
    key: string;
    data: HydratableProjectData;
    record: StoredRecentProjectBranchesV1;
    transaction: ProjectLoadTransaction;
    shouldProceed?: () => boolean;
}): Promise<PreparedBranchBundle> {
    const { key, data, record, transaction, shouldProceed } = input;
    if (record.projectId !== data.meta.projectId) {
        logger.error(new Error(`Recent project branches identity mismatch for key: ${key}`));
        return { status: 'outcome', outcome: abandonAndClassifyFailure(transaction, shouldProceed) };
    }
    if (isTransitionSuperseded(transaction, shouldProceed)) {
        transaction.abandon();
        return { status: 'outcome', outcome: 'aborted' };
    }

    let prepared: Awaited<ReturnType<typeof prepareExternalProjectDocument>>;
    try {
        prepared = await prepareExternalProjectDocument(record.sdaw, record.projectId, {
            maxSupportedDocumentVersion: CURRENT_PROJECT_VERSION,
            branchState: record.branchState,
        });
    } catch (error) {
        if (isNewerProjectVersionError(error)) {
            logger.warn('Refused newer recent project branches version', error);
            return {
                status: 'outcome',
                outcome: reportNewerBranchVersion(
                    transaction,
                    `Refused newer recent project branches version for key: ${key}`,
                    shouldProceed
                ),
            };
        }
        logger.error(new Error('Failed to prepare recent project branches', { cause: error }));
        return { status: 'outcome', outcome: abandonAndClassifyFailure(transaction, shouldProceed) };
    }

    if (isTransitionSuperseded(transaction, shouldProceed)) {
        transaction.abandon();
        return { status: 'outcome', outcome: 'aborted' };
    }
    return { status: 'ok', commit: prepared.commit };
}

async function commitMultiBranchLoad(input: {
    data: HydratableProjectData;
    record: StoredRecentProjectBranchesV1;
    commit: Awaited<ReturnType<typeof prepareExternalProjectDocument>>['commit'];
    transaction: ProjectLoadTransaction;
    outgoingProject: OutgoingProjectDisposition | undefined;
    requireDurable: boolean;
    shouldProceed?: () => boolean;
}): Promise<MultiBranchLoadOutcome> {
    const { data, record, commit, transaction, outgoingProject, requireDurable, shouldProceed } = input;
    let loaded: boolean;
    try {
        loaded = await loadProject({
            directory: {
                projectId: record.projectId,
                projectName: data.meta.name,
                createdAt: data.meta.createdAt,
                decodedAudioBuffers: {},
                frozenAudioBuffers: {},
                media: new Map(),
                audioFromBrowserStorage: true,
                commitDocument: commit,
            },
            transaction,
            explicit: true,
            outgoingProject,
            shouldProceed,
        });
    } catch (error) {
        logger.error(new Error('Failed to load recent project branches', { cause: error }));
        return isTransactionOnlySuperseded(transaction) ? 'aborted' : 'failed';
    }

    if (!loaded) {
        return isTransitionSuperseded(transaction, shouldProceed) ? 'aborted' : 'failed';
    }
    const durabilityPending = projectStore.value?.identityPersistencePending === true;
    if (isTransactionOnlySuperseded(transaction)) {
        return 'aborted';
    }
    if (requireDurable && durabilityPending) {
        return 'failed';
    }
    try {
        await writeProjectJson(JSON.stringify(data));
    } catch (error) {
        logger.warn('Failed to publish active project JSON:', error);
    }
    await forgetPreviousProjectFolder(
        data.meta.projectId,
        'Project opened, but this browser could not update its startup folder.'
    );
    return 'committed';
}

export async function tryLoadRecentProjectBranches({
    key,
    data,
    transaction,
    outgoingProject,
    requireDurable,
    shouldProceed,
}: TryLoadRecentProjectBranchesInput): Promise<MultiBranchLoadOutcome | null> {
    const bundleResult = await readBranchBundleForLoad(key, transaction, shouldProceed);
    if (bundleResult.status === 'none') {
        return null;
    }
    if (bundleResult.status === 'outcome') {
        return bundleResult.outcome;
    }

    const prepared = await prepareMultiBranchDocument({
        key,
        data,
        record: bundleResult.record,
        transaction,
        shouldProceed,
    });
    if (prepared.status === 'outcome') {
        return prepared.outcome;
    }

    return commitMultiBranchLoad({
        data,
        record: bundleResult.record,
        commit: prepared.commit,
        transaction,
        outgoingProject,
        requireDurable,
        shouldProceed,
    });
}
