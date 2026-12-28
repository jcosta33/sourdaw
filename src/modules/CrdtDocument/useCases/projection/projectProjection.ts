import { logger } from '#/infra/logger/appLogger';
import { resetAutomergeStorageProjections } from '#/infra/store/storage/createAutomergeStorage';

import { agentProjectRepairStateStore } from '../../stores/agentProjectRepairStateStore';
import { DOC_PREFIX_ROOT } from '../crdtDocumentTypes';
import { inspectCurrentAgentProjectRepairState } from '../inspectCurrentAgentProjectRepairState';

import { projectSlotProjectionRegistry } from './projectSlotProjections';

type ProjectStoreProjectionListener = () => void;

const projectStoreProjectionListeners = new Set<ProjectStoreProjectionListener>();

/** Observe completion of a full projection from the current root into every project store. */
export function subscribeToProjectStoreProjections(listener: ProjectStoreProjectionListener): () => void {
    projectStoreProjectionListeners.add(listener);
    return () => {
        projectStoreProjectionListeners.delete(listener);
    };
}

function notifyProjectStoreProjectionListeners(): void {
    for (const listener of projectStoreProjectionListeners) {
        try {
            listener();
        } catch (error) {
            logger.warn('[CrdtDocument] Project store projection listener error:', error);
        }
    }
}

/**
 * Re-project every root slot from the document into its store.
 *
 * Used for bulk and document-origin changes (load, merge, sync, snapshot
 * restore), where the set of keys that moved is not knowable. A change that a
 * local CRDT-backed store performed names its slots and goes through
 * `projectChangedCrdtSlots` instead.
 *
 * A full project load resets projections first so local default writes used to
 * clear transient module state cannot rebase over the newly loaded authority.
 * Any other projection re-reads the project already open, so each store keeps
 * the runtime fields it never persists: a collaborator's change must not stop
 * the local transport.
 */
type ProjectCrdtToStoresInput = {
    resetProjections?: boolean;
};

export function projectCrdtToStores({ resetProjections = false }: ProjectCrdtToStoresInput = {}): void {
    const projections = projectSlotProjectionRegistry.read('projectCrdtToStores');
    if (resetProjections) {
        resetAutomergeStorageProjections(DOC_PREFIX_ROOT);
    }
    const repairState = inspectCurrentAgentProjectRepairState();
    agentProjectRepairStateStore.set(repairState);
    if (repairState) {
        return;
    }
    for (const projection of projections) {
        projection.hydrate({ keepLocalRuntimeState: !resetProjections });
    }
    notifyProjectStoreProjectionListeners();
}
