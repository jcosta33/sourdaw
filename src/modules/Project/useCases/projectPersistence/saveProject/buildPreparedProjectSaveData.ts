import { executeAppAction, isAppActionConflictError } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { countSettledTakes } from '#/modules/Transport/useCases';

import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../stores/projectStore';
import { buildProjectData } from '../fileIO/buildProjectData';

import { ProjectSnapshotSupersededError } from './ProjectSnapshotSupersededError';
import { authorizedPreparations, type SavePreparationIntent } from './savePreparationAuthority';

type SaveAuthority = {
    readonly projectId: string;
    readonly createdAt: number;
    readonly isCurrent: () => boolean;
};

const SAVE_PREPARATION_TIMEOUT_MS = 30_000;
const MAX_SAVE_PREPARATION_ATTEMPTS = 3;

function readCurrentProject(authority: SaveAuthority, signal: AbortSignal) {
    signal.throwIfAborted();
    if (
        !authority.isCurrent() ||
        agentProjectRepairStateStore.value !== null ||
        projectLoadFailureStore.value !== null
    ) {
        throw new Error('Project authority changed during Save preparation');
    }
    const project = projectStore.value;
    if (project?.projectId !== authority.projectId || project.createdAt !== authority.createdAt) {
        throw new Error('Project identity changed during Save preparation');
    }
    if (project.identityMigrationPending) {
        throw new Error('Project Save preparation requires settled project identity');
    }
    return project;
}

type PrepareSaveRevisionResult =
    | { readonly status: 'stale' }
    | { readonly status: 'prepared'; readonly revision: string; readonly initializedLegacyArrangement: boolean };

async function prepareSaveRevision(authority: SaveAuthority, signal: AbortSignal): Promise<PrepareSaveRevisionResult> {
    const intent: SavePreparationIntent = Object.freeze({ intent: 'prepareSnapshot' });
    const request = {
        readProject: () => readCurrentProject(authority, signal),
        initializedLegacyArrangement: false,
        stale: false,
    };
    authorizedPreparations.set(intent, request);
    let revision: string | undefined;
    try {
        await executeAppAction(
            { type: 'saveProject', payload: intent },
            {
                signal,
                skipUndo: true,
                skipMacroRecording: true,
                onCommitted: () => {
                    revision = captureProjectRevision();
                },
            }
        );
    } catch (error) {
        if (request.stale && isAppActionConflictError(error)) {
            return { status: 'stale' };
        }
        throw error;
    } finally {
        authorizedPreparations.delete(intent);
    }
    if (request.stale) {
        return { status: 'stale' };
    }
    if (revision === undefined) {
        throw new Error('Project Save preparation did not commit');
    }
    return { status: 'prepared', revision, initializedLegacyArrangement: request.initializedLegacyArrangement };
}

export async function buildPreparedProjectSaveData(authority: SaveAuthority) {
    const signal = AbortSignal.timeout(SAVE_PREPARATION_TIMEOUT_MS);
    let exhaustedRevision: string | undefined;
    for (let attempt = 0; attempt < MAX_SAVE_PREPARATION_ATTEMPTS; attempt += 1) {
        readCurrentProject(authority, signal);
        if (attempt === MAX_SAVE_PREPARATION_ATTEMPTS - 1) {
            exhaustedRevision = captureProjectRevision();
        }
        const prepared = await prepareSaveRevision(authority, signal);
        readCurrentProject(authority, signal);
        if (prepared.status === 'stale') {
            continue;
        }
        const { revision, initializedLegacyArrangement } = prepared;
        if (initializedLegacyArrangement) {
            exhaustedRevision = undefined;
            continue;
        }
        exhaustedRevision = revision;
        if (captureProjectRevision() !== revision) {
            continue;
        }

        // The take count and snapshot revision must be observed in the same turn.
        const settledTakesAtSnapshot = countSettledTakes();
        const built = await buildProjectData({ includeAudioBuffers: false, preparedRevision: revision });
        readCurrentProject(authority, signal);
        if (captureProjectRevision() !== revision) {
            continue;
        }
        if (!built) {
            throw new Error('Project snapshot could not be built');
        }
        return { built, settledTakesAtSnapshot };
    }
    readCurrentProject(authority, signal);
    if (exhaustedRevision !== undefined && captureProjectRevision() !== exhaustedRevision) {
        throw new ProjectSnapshotSupersededError('Project kept changing during Save preparation');
    }
    throw new Error('Project kept changing during Save preparation');
}
