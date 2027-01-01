import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type RenderProjectSectionJobSnapshot } from '../events/audioRenderingAppActions';

/**
 * Sample-rate bounds the render-job contract admits. They gate an AI-requested
 * section render before any audio work starts, so a value outside every
 * OfflineAudioContext's practical range is refused rather than rendered.
 */
export const MIN_RENDER_JOB_SAMPLE_RATE = 8_000;
export const MAX_RENDER_JOB_SAMPLE_RATE = 192_000;

const JOB_KEYS = ['jobId', 'sectionId', 'sectionName', 'startBeat', 'endBeat', 'sampleRate', 'tailSeconds'] as const;

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isDenseNonEmptyArray(value: unknown): value is unknown[] {
    if (!Array.isArray(value) || value.length === 0) {
        return false;
    }
    for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) {
            return false;
        }
    }
    return true;
}

function hasValidJobTiming(startBeat: unknown, endBeat: unknown, tailSeconds: unknown): boolean {
    return (
        typeof startBeat === 'number' &&
        Number.isFinite(startBeat) &&
        typeof endBeat === 'number' &&
        Number.isFinite(endBeat) &&
        endBeat > startBeat &&
        typeof tailSeconds === 'number' &&
        Number.isFinite(tailSeconds) &&
        tailSeconds >= 0
    );
}

function hasValidJobSampleRate(sampleRate: unknown): boolean {
    return (
        typeof sampleRate === 'number' &&
        Number.isInteger(sampleRate) &&
        sampleRate >= MIN_RENDER_JOB_SAMPLE_RATE &&
        sampleRate <= MAX_RENDER_JOB_SAMPLE_RATE
    );
}

export function isRenderProjectSectionJob(value: unknown): value is RenderProjectSectionJobSnapshot {
    if (!isRecord(value) || Object.keys(value).length !== JOB_KEYS.length) {
        return false;
    }
    if (!JOB_KEYS.every((key) => Object.hasOwn(value, key))) {
        return false;
    }
    const { jobId, sectionId, sectionName, startBeat, endBeat, sampleRate, tailSeconds } = value;
    return (
        isNonEmptyString(jobId) &&
        isNonEmptyString(sectionId) &&
        typeof sectionName === 'string' &&
        hasValidJobTiming(startBeat, endBeat, tailSeconds) &&
        hasValidJobSampleRate(sampleRate)
    );
}

export function validateRenderProjectSectionJobs(
    sectionIds: readonly string[],
    jobs: readonly RenderProjectSectionJobSnapshot[] | undefined
): readonly RenderProjectSectionJobSnapshot[] | null {
    if (!jobs || jobs.length === 0 || jobs.length !== sectionIds.length) {
        return null;
    }
    const jobIds = new Set<string>();
    for (let index = 0; index < jobs.length; index += 1) {
        const job = jobs[index];
        if (!job || !isRenderProjectSectionJob(job) || sectionIds[index] !== job.sectionId || jobIds.has(job.jobId)) {
            return null;
        }
        jobIds.add(job.jobId);
    }
    return jobs;
}

function jobsMatch(a: RenderProjectSectionJobSnapshot, b: RenderProjectSectionJobSnapshot): boolean {
    return (
        a.jobId === b.jobId &&
        a.sectionId === b.sectionId &&
        a.sectionName === b.sectionName &&
        a.startBeat === b.startBeat &&
        a.endBeat === b.endBeat &&
        a.sampleRate === b.sampleRate &&
        a.tailSeconds === b.tailSeconds
    );
}

function hasMatchingUniqueJobs(sectionIds: readonly unknown[], jobs: readonly unknown[]): boolean {
    if (sectionIds.length !== jobs.length) {
        return false;
    }
    const jobIds = new Set<string>();
    for (let index = 0; index < jobs.length; index += 1) {
        const sectionId = sectionIds[index];
        const job = jobs[index];
        if (
            !isNonEmptyString(sectionId) ||
            !isRenderProjectSectionJob(job) ||
            sectionId !== job.sectionId ||
            jobIds.has(job.jobId)
        ) {
            return false;
        }
        jobIds.add(job.jobId);
    }
    return true;
}

export function isRemoveRenderedProjectSectionsPayload(
    payload: unknown
): payload is { sectionIds: string[]; jobs: RenderProjectSectionJobSnapshot[] } {
    if (
        !isRecord(payload) ||
        Object.keys(payload).length !== 2 ||
        !Object.hasOwn(payload, 'sectionIds') ||
        !Object.hasOwn(payload, 'jobs')
    ) {
        return false;
    }
    const { sectionIds, jobs } = payload;
    return isDenseNonEmptyArray(sectionIds) && isDenseNonEmptyArray(jobs) && hasMatchingUniqueJobs(sectionIds, jobs);
}

export function isRenderProjectSectionsSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (
        action.type !== 'renderProjectSections' ||
        redoAction !== undefined ||
        inverseAction?.type !== 'removeRenderedProjectSections' ||
        !isRemoveRenderedProjectSectionsPayload(action.payload) ||
        !isRemoveRenderedProjectSectionsPayload(inverseAction.payload)
    ) {
        return false;
    }
    const forward = action.payload;
    const inverse = inverseAction.payload;
    return (
        forward.sectionIds.length === inverse.sectionIds.length &&
        forward.sectionIds.every((sectionId, index) => sectionId === inverse.sectionIds[index]) &&
        forward.jobs.length === inverse.jobs.length &&
        forward.jobs.every((job, index) => {
            const inverseJob = inverse.jobs[index];
            return inverseJob !== undefined && jobsMatch(job, inverseJob);
        })
    );
}
