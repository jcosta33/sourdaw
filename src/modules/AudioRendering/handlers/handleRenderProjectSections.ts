import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type RenderProjectSectionJobSnapshot } from '../events/audioRenderingAppActions';
import { getAgentSectionRenderArtifacts } from '../useCases/getAgentSectionRenderArtifacts';
import { renderAgentProjectSections } from '../useCases/renderAgentProjectSections';

import {
    isRenderProjectSectionsSessionEntry,
    validateRenderProjectSectionJobs,
} from './isRenderProjectSectionsSessionEntry';

type RenderProjectSectionsAction = Extract<AppAction, { type: 'renderProjectSections' }>;

function getJobs(action: RenderProjectSectionsAction): readonly RenderProjectSectionJobSnapshot[] | null {
    return validateRenderProjectSectionJobs(action.payload.sectionIds, action.payload.jobs);
}

function artifactsDoNotConflict(jobs: readonly RenderProjectSectionJobSnapshot[]): boolean {
    const artifactsByJobId = new Map(getAgentSectionRenderArtifacts().map((artifact) => [artifact.jobId, artifact]));
    return jobs.every((job) => {
        const artifact = artifactsByJobId.get(job.jobId);
        return (
            artifact === undefined ||
            (artifact.sectionId === job.sectionId &&
                artifact.sectionName === job.sectionName &&
                artifact.startBeat === job.startBeat &&
                artifact.endBeat === job.endBeat &&
                artifact.sampleRate === job.sampleRate &&
                artifact.tailSeconds === job.tailSeconds)
        );
    });
}

export const handleRenderProjectSections = createHandler<'renderProjectSections'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => {
        const jobs = getJobs(action);
        return jobs !== null && artifactsDoNotConflict(jobs);
    },
    validate: (action) => {
        const jobs = getJobs(action);
        return jobs !== null && artifactsDoNotConflict(jobs);
    },
    execute: (action, context) => {
        const jobs = getJobs(action);
        if (!jobs || !artifactsDoNotConflict(jobs)) {
            return { status: 'conflict' };
        }
        let sourceRevision: string | null = null;
        let renderFlight: Promise<void> | null = null;
        // A batch settlement covers every job at once, so its work id names that whole set.
        const batchWorkId = jobs.map((job) => job.jobId).join(',');
        const render = () => {
            sourceRevision ??= captureProjectRevision();
            renderFlight ??= renderAgentProjectSections({
                jobs,
                sourceRevision,
                signal: context?.signal,
                onRenderAttempt: (job) =>
                    context?.onDeferredEffectAttempt?.({
                        kind: 'work-attempt',
                        operation: action.type,
                        workId: job.jobId,
                    }),
                owner: context?.workOwner ?? null,
                onReceipt: (receipt) =>
                    context?.onDeferredEffectAttempt?.({
                        kind: 'render-receipt',
                        operation: action.type,
                        workId: receipt.phase === 'batch-settled' ? batchWorkId : receipt.provenance.jobId,
                        receipt,
                    }),
            });
            return renderFlight;
        };
        return { status: 'written', afterCommit: render, afterAmbiguousCommit: render };
    },
    describe: (action) => {
        const jobs = getJobs(action);
        const label = jobs
            ? `Render ${jobs.map((job) => `"${job.sectionName}" (${job.sectionId}) as ${job.jobId}`).join(', ')} into session-owned artifacts`
            : 'Render project sections into session-owned artifacts';
        return {
            label,
            inverseAction:
                jobs && artifactsDoNotConflict(jobs)
                    ? {
                          type: 'removeRenderedProjectSections',
                          payload: { sectionIds: [...action.payload.sectionIds], jobs: [...jobs] },
                      }
                    : null,
        };
    },
    validateSessionEntry: isRenderProjectSectionsSessionEntry,
    undoable: true,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
});
