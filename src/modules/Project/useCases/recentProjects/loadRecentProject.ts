import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { checkProjectDataVersion } from '../../models/ProjectData';
import {
    projectDirectoryBinding,
    type ProjectDirectoryBinding,
} from '../../repositories/project/projectDirectoryBinding';
import { readNamedProjectJson } from '../../repositories/project/readNamedProjectJson';
import { writeProjectJson } from '../../repositories/project/writeProjectJson';
import { projectStore } from '../../stores/projectStore';
import { forgetPreviousProjectFolder } from '../projectPersistence/helpers/forgetPreviousProjectFolder';
import { getNewerProjectVersionMessage } from '../projectPersistence/helpers/getNewerProjectVersionMessage';
import {
    isHydratableProjectData,
    type HydratableProjectData,
} from '../projectPersistence/helpers/isHydratableProjectData';
import { isNewerProjectVersionError } from '../projectPersistence/helpers/isNewerProjectVersionError';
import { normalizeLegacyProjectData } from '../projectPersistence/helpers/normalizeLegacyProjectData';
import { pausedProjectDirectoryWrites } from '../projectPersistence/helpers/pausedProjectDirectoryWrites';
import { replaceProjectData } from '../projectPersistence/helpers/replaceProjectData';
import {
    runProjectLoadTransaction,
    type ProjectLoadTransaction,
} from '../projectPersistence/helpers/runProjectLoadTransaction';
import { loadProject } from '../projectPersistence/loadProject';
import { prepareProjectDirectoryRead } from '../projectPersistence/projectDirectoryRead';

import { tryLoadRecentProjectBranches } from './loadRecentProjectBranches';

import type { OutgoingProjectDisposition } from '../projectPersistence/helpers/resetCrdtProjectWithTransportStopped';

const { bindProjectDirectoryRoot, loadProjectDirectoryBinding } = projectDirectoryBinding;

/**
 * Why a recent-project load ended the way it did. Callers must distinguish
 * these before reacting: 'not-found' is the only definitive-dead-entry
 * outcome (safe to prune), 'newer-version' means the project was made with a
 * newer version of Sourdaw (already notified; do not recover or prune),
 * 'failed' is transient/corrupt-data (notify, keep the entry), and 'aborted'
 * means a newer transition superseded this load (do nothing — the successor owns
 * the project now).
 */
export type LoadRecentProjectOutcome = 'committed' | 'not-found' | 'newer-version' | 'failed' | 'aborted';

type LoadRecentProjectOptions = {
    /** A discard caller restores the saved state in place of the edits, so those edits must not be saved. */
    readonly outgoingProject?: OutgoingProjectDisposition;
    /** A recovery path may only accept a load whose CRDT snapshot compacted. */
    readonly requireDurable?: boolean;
    /** A discard caller keeps this true only while its captured project authority is still current. */
    readonly shouldProceed?: () => boolean;
    /** A caller that must claim its place in the transition order before it reads allocates the transaction itself. */
    readonly transaction?: ProjectLoadTransaction;
};

function isTransitionSuperseded(transaction: ProjectLoadTransaction, shouldProceed?: () => boolean): boolean {
    return (
        transaction.signal.aborted || !transaction.canActivate() || (shouldProceed !== undefined && !shouldProceed())
    );
}

type LoadRecentProjectDirectoryInput = {
    key: string;
    transaction: ProjectLoadTransaction;
    outgoingProject: OutgoingProjectDisposition | undefined;
    requireDurable: boolean;
    shouldProceed?: () => boolean;
};

async function rememberRecentProjectDirectory(
    projectId: string,
    root: FileSystemDirectoryHandle,
    key: string
): Promise<void> {
    try {
        await bindProjectDirectoryRoot(projectId, root, key);
    } catch (error) {
        logger.warn('Opened recent project folder could not be remembered:', error);
        notifyUser('Project opened, but this browser could not remember its folder.', 'warning');
    }
}

function isTransactionOnlySuperseded(transaction: ProjectLoadTransaction): boolean {
    return transaction.signal.aborted || !transaction.canActivate();
}

function classifyDirectoryLoadError(
    enteredLoadProject: boolean,
    transaction: ProjectLoadTransaction,
    shouldProceed?: () => boolean
): LoadRecentProjectOutcome {
    if (enteredLoadProject) {
        return isTransactionOnlySuperseded(transaction) ? 'aborted' : 'failed';
    }
    return isTransitionSuperseded(transaction, shouldProceed) ? 'aborted' : 'failed';
}

function handleDirectoryLoadError(
    error: unknown,
    enteredLoadProject: boolean,
    transaction: ProjectLoadTransaction,
    shouldProceed?: () => boolean
): LoadRecentProjectOutcome {
    if (isNewerProjectVersionError(error)) {
        let superseded: boolean;
        if (enteredLoadProject) {
            superseded = isTransactionOnlySuperseded(transaction);
        } else {
            superseded = isTransitionSuperseded(transaction, shouldProceed);
        }
        if (superseded) {
            transaction.abandon();
            return 'aborted';
        }
        transaction.abandon();
        logger.warn('Refused newer recent project directory version', error);
        notifyUser(getNewerProjectVersionMessage(), 'error');
        return 'newer-version';
    }
    logger.error(new Error('Failed to read or open recent project directory', { cause: error }));
    return classifyDirectoryLoadError(enteredLoadProject, transaction, shouldProceed);
}

async function loadAvailableRecentDirectoryBinding(key: string): Promise<ProjectDirectoryBinding | null> {
    if (typeof window === 'undefined' || typeof window.showDirectoryPicker !== 'function') {
        return null;
    }
    const binding = await loadProjectDirectoryBinding(`recent:${key}`);
    if (!binding || pausedProjectDirectoryWrites.isPaused(binding.projectId)) {
        return null;
    }
    return binding;
}

async function finalizeRecentDirectoryOpen({
    binding,
    key,
    transaction,
    requireDurable,
}: {
    binding: ProjectDirectoryBinding;
    key: string;
    transaction: ProjectLoadTransaction;
    requireDurable: boolean;
}): Promise<LoadRecentProjectOutcome> {
    // Capture durability and transaction ownership synchronously before
    // awaiting IndexedDB bookmark persistence, while this load still owns
    // `projectStore.value`.
    const durabilityPending = projectStore.value?.identityPersistencePending === true;
    if (isTransactionOnlySuperseded(transaction)) {
        return 'aborted';
    }
    if (requireDurable && durabilityPending) {
        return 'failed';
    }
    await rememberRecentProjectDirectory(binding.projectId, binding.root, key);
    return 'committed';
}

async function loadRecentProjectDirectory({
    key,
    transaction,
    outgoingProject,
    requireDurable,
    shouldProceed,
}: LoadRecentProjectDirectoryInput): Promise<LoadRecentProjectOutcome | null> {
    let enteredLoadProject = false;
    try {
        const binding = await loadAvailableRecentDirectoryBinding(key);
        if (!binding) {
            return null;
        }
        const canContinue = () => transaction.canActivate() && shouldProceed?.() !== false;
        const directory = await prepareProjectDirectoryRead(binding, canContinue);
        if (!canContinue()) {
            return 'aborted';
        }
        enteredLoadProject = true;
        const loaded = await loadProject({ directory, transaction, explicit: true, outgoingProject, shouldProceed });
        if (!loaded) {
            return isTransitionSuperseded(transaction, shouldProceed) ? 'aborted' : 'failed';
        }
        return await finalizeRecentDirectoryOpen({ binding, key, transaction, requireDurable });
    } catch (error) {
        return handleDirectoryLoadError(error, enteredLoadProject, transaction, shouldProceed);
    }
}

type ParseRecentProjectResult =
    { status: 'ok'; data: HydratableProjectData } | { status: 'outcome'; outcome: LoadRecentProjectOutcome };

function parseRecentProjectData(
    raw: string,
    key: string,
    transaction: ProjectLoadTransaction,
    shouldProceed?: () => boolean
): ParseRecentProjectResult {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        logger.error(new Error('Failed to parse recent project', { cause: error }));
        return { status: 'outcome', outcome: 'failed' };
    }

    const versionCheck = checkProjectDataVersion(parsed);
    if (versionCheck.status === 'too-new') {
        if (isTransitionSuperseded(transaction, shouldProceed)) {
            transaction.abandon();
            return { status: 'outcome', outcome: 'aborted' };
        }
        transaction.abandon();
        logger.warn(`Newer project version (${versionCheck.version}) for key: ${key}`);
        notifyUser(getNewerProjectVersionMessage(), 'error');
        return { status: 'outcome', outcome: 'newer-version' };
    }

    let data: unknown;
    try {
        data = normalizeLegacyProjectData(parsed);
    } catch (error) {
        logger.error(new Error('Failed to normalize recent project', { cause: error }));
        return { status: 'outcome', outcome: 'failed' };
    }

    if (!isHydratableProjectData(data)) {
        logger.warn(`Unsupported project version for key: ${key}`);
        return { status: 'outcome', outcome: 'failed' };
    }

    return { status: 'ok', data };
}

type OpenParsedRecentProjectInput = {
    key: string;
    data: HydratableProjectData;
    transaction: ProjectLoadTransaction;
    outgoingProject: OutgoingProjectDisposition | undefined;
    requireDurable: boolean;
    shouldProceed?: () => boolean;
};

async function openParsedRecentProject({
    key,
    data,
    transaction,
    outgoingProject,
    requireDurable,
    shouldProceed,
}: OpenParsedRecentProjectInput): Promise<LoadRecentProjectOutcome> {
    const multiBranchOutcome = await tryLoadRecentProjectBranches({
        key,
        data,
        transaction,
        outgoingProject,
        requireDurable,
        shouldProceed,
    });
    if (multiBranchOutcome !== null) {
        return multiBranchOutcome;
    }

    let result: Awaited<ReturnType<typeof replaceProjectData>>;
    try {
        result = await replaceProjectData({
            afterCommit: () => writeProjectJson(JSON.stringify(data)),
            context: 'loadRecentProject',
            data,
            outgoingProject,
            shouldProceed,
            transaction,
        });
    } catch (error) {
        logger.error(new Error('Failed to replace project data', { cause: error }));
        return isTransitionSuperseded(transaction, shouldProceed) ? 'aborted' : 'failed';
    }

    if (result.status === 'committed') {
        await forgetPreviousProjectFolder(
            data.meta.projectId,
            'Project opened, but this browser could not update its startup folder.'
        );
        return requireDurable && !result.durable ? 'failed' : 'committed';
    }
    if (result.status === 'failed') {
        return 'failed';
    }
    return isTransitionSuperseded(transaction, shouldProceed) ? 'aborted' : 'failed';
}

export async function loadRecentProject(
    key: string,
    {
        outgoingProject,
        requireDurable = false,
        shouldProceed,
        transaction = runProjectLoadTransaction(),
    }: LoadRecentProjectOptions = {}
): Promise<LoadRecentProjectOutcome> {
    const directoryOutcome = await loadRecentProjectDirectory({
        key,
        transaction,
        outgoingProject,
        requireDurable,
        shouldProceed,
    });
    if (directoryOutcome !== null) {
        return directoryOutcome;
    }
    let raw: string | null;
    try {
        // Reads IndexedDB, the only store project content is written to; legacy
        // localStorage mirrors are not consulted.
        raw = await readNamedProjectJson(key);
    } catch (error) {
        logger.error(new Error('Failed to read recent project', { cause: error }));
        return 'failed';
    }

    if (!raw) {
        logger.warn(`No project data found for key: ${key}`);
        return 'not-found';
    }

    const parsed = parseRecentProjectData(raw, key, transaction, shouldProceed);
    if (parsed.status === 'outcome') {
        return parsed.outcome;
    }
    const { data } = parsed;

    if (shouldProceed !== undefined && !shouldProceed()) {
        return 'aborted';
    }

    return openParsedRecentProject({
        key,
        data,
        transaction,
        outgoingProject,
        requireDurable,
        shouldProceed,
    });
}
