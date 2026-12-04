import { findAutomergeStorageRawProjectionLosses } from '#/infra/store/storage/createAutomergeStorage';

import { DOC_PREFIX_ROOT } from '../models/CrdtDocumentTypes';
import { automergeRepository } from '../repositories/automergeRepository';
import { type AgentProjectRepairState } from '../stores/agentProjectRepairStateStore';

import { agentProjectInspectionPort } from './agentProjectInspectionPort';
import { captureProjectRevision } from './captureProjectRevision';

/**
 * Whether the merged project must stop projecting and refuse edits until it is repaired.
 *
 * An Automerge conflict is not a reason: every peer resolves it to the same
 * winning value, the stores project that value, and the losing alternatives
 * stay in the document's history. Only content the stores cannot carry (a raw
 * projection loss), broken invariants, or an inspection that could not run
 * hold the project.
 */
export function inspectCurrentAgentProjectRepairState(): AgentProjectRepairState | null {
    if (!agentProjectInspectionPort.isConfigured()) {
        return null;
    }
    const projectDocument = automergeRepository.getDoc<Record<string, unknown>>(DOC_PREFIX_ROOT);
    if (!projectDocument) {
        return null;
    }
    const rawProjectionLosses = findAutomergeStorageRawProjectionLosses({
        docId: DOC_PREFIX_ROOT,
        document: projectDocument,
    });
    const inspection = (() => {
        try {
            return agentProjectInspectionPort.inspect({ projectDocument, targetIds: [] });
        } catch {
            return null;
        }
    })();
    if (inspection?.projectInvariantsValid && inspection.audioGraphValid && rawProjectionLosses.length === 0) {
        return null;
    }
    return {
        audioGraphValid: inspection?.audioGraphValid ?? false,
        detectedRevision: captureProjectRevision(),
        inspectionAvailable: inspection !== null,
        projectInvariantsValid: inspection?.projectInvariantsValid ?? false,
        rawProjectRetained: true,
        repairCandidates: [
            {
                kind: 'repair-project-invariants',
                targetIds: rawProjectionLosses.map((slot) => `@project/raw/${slot}`),
            },
        ],
        status: 'repair-required',
    };
}
