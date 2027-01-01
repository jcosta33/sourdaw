import { setTimeout as delay } from 'node:timers/promises';

import {
    type CheckpointFileIdentity,
    checkpointObserverFiles,
    checkpointRequestLimit,
    checkpointResultLimit,
    createCheckpointFile,
    decodeCheckpointFile,
    removeCheckpointFile,
} from './gitCheckpointWindowsFiles.ts';
import { diagnosticEnv, windowsCheckpointProbeLimit } from './gitCheckpointProcess.ts';
import { checkpointActiveProcessLimit, createCheckpointJob, type CheckpointJobActivity } from './gitCheckpointWindowsJob.ts';

const totalProcessMonitorThreshold = 48;
export type WindowsCheckpointAdmission = 'known-zero-start' | 'drained' | 'unresolved';
export type WindowsCheckpointInspection = {
    admission: WindowsCheckpointAdmission;
    evidence: Record<string, unknown>;
};

let nextObservationAllowed = true;
let unresolvedEvidence: Record<string, unknown> | null = null;

function environment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(diagnosticEnv)) {
        if (key.toUpperCase().startsWith('NODE_')) {
            continue;
        }
        env[key] = value;
    }
    env.NODE_DISABLE_COMPILE_CACHE = '1';
    env.SOURDAW_CHECKPOINT_TRACE2_INHERITED = process.env.GIT_TRACE2_EVENT ?? '__unset__';
    return env;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseObservation(path: string) {
    const observation: unknown = JSON.parse(decodeCheckpointFile(path, checkpointResultLimit));
    if (!isRecord(observation)) {
        throw new Error('invalid checkpoint result');
    }
    const selection = observation.sourceSelection;
    if (
        !(typeof observation.head === 'string' || observation.head === null) ||
        typeof observation.gitVersion !== 'string' ||
        !(typeof observation.common === 'string' || observation.common === null) ||
        !(typeof observation.objects === 'string' || observation.objects === null) ||
        !isRecord(observation.index) ||
        !isRecord(observation.sources) ||
        !isRecord(observation.fanouts) ||
        typeof observation.trace2 !== 'string' ||
        !isRecord(selection) ||
        typeof selection.selected !== 'number' ||
        !Number.isSafeInteger(selection.selected) ||
        selection.selected < 0 ||
        typeof selection.omitted !== 'number' ||
        !Number.isSafeInteger(selection.omitted) ||
        selection.omitted < 0 ||
        typeof selection.stagedDiscovery !== 'string' ||
        typeof selection.pathspecDiscovery !== 'string' ||
        !(typeof selection.candidateDiscovery === 'string' || isRecord(selection.candidateDiscovery)) ||
        typeof observation.windowsProbeCount !== 'number' ||
        !Number.isSafeInteger(observation.windowsProbeCount) ||
        observation.windowsProbeCount < 1 ||
        observation.windowsProbeCount > windowsCheckpointProbeLimit
    ) {
        throw new Error('incomplete checkpoint result');
    }
    return observation;
}

function partialObservation(path: string): Record<string, unknown> {
    try {
        const value: unknown = JSON.parse(decodeCheckpointFile(path, checkpointResultLimit));
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            return value;
        }
    } catch {
        // A partial may be empty, interrupted or over the evidence limit.
    }
    return {};
}

function inspection(admission: WindowsCheckpointAdmission, evidence: Record<string, unknown>): WindowsCheckpointInspection {
    return { admission, evidence: { ...evidence, admission } };
}

export function checkpointAdmission(activity: CheckpointJobActivity): WindowsCheckpointAdmission {
    if (activity.start === 'unknown') {
        return 'unresolved';
    }
    if (activity.start === 'not-started') {
        return 'known-zero-start';
    }
    if (!activity.activityProven || !activity.directExited || activity.active !== 0) {
        return 'unresolved';
    }
    return 'drained';
}

export async function runWindowsCheckpointObserver(
    script: string,
    request: string,
    partialPath: string
): Promise<WindowsCheckpointInspection> {
    if (!nextObservationAllowed) {
        if (unresolvedEvidence) {
            return inspection('unresolved', { error: 'previous Windows observer remains unresolved', previous: unresolvedEvidence });
        }
        return inspection('known-zero-start', { error: 'previous Windows observer did not complete' });
    }
    nextObservationAllowed = false;
    if (Buffer.byteLength(request) > checkpointRequestLimit) {
        return inspection('known-zero-start', { error: 'observer request exceeds 4 MiB' });
    }

    const partial = partialPath;
    let files: ReturnType<typeof checkpointObserverFiles>;
    try {
        files = checkpointObserverFiles(partial);
    } catch (error) {
        return inspection('known-zero-start', { error: 'invalid Windows observer path', detail: String(error) });
    }
    let job: Awaited<ReturnType<typeof createCheckpointJob>>;
    try {
        job = await createCheckpointJob();
    } catch (error) {
        return inspection('known-zero-start', { error: 'Windows observer job unavailable', detail: String(error) });
    }

    const transientFiles: { path: string; identity: CheckpointFileIdentity }[] = [];
    let partialCreated = false;
    let reason = 'observer failed';
    try {
        createCheckpointFile(partial, Buffer.alloc(0));
        partialCreated = true;
        const requestIdentity = createCheckpointFile(files.request, Buffer.from(request));
        transientFiles.push({ path: files.request, identity: requestIdentity });
        const resultIdentity = createCheckpointFile(files.result, Buffer.alloc(0));
        transientFiles.push({ path: files.result, identity: resultIdentity });
        job.launch(script, partial, environment());

        const deadline = process.hrtime.bigint() + 4_000_000_000n;
        do {
            const status = job.status();
            if (status.total > totalProcessMonitorThreshold) {
                reason = 'observer process count exceeded monitoring threshold';
                break;
            }
            if (status.exited) {
                if (status.active !== 0) {
                    reason = 'observer left active job members';
                } else {
                    reason = status.exitCode === 0 ? 'complete' : 'observer exited early';
                }
                break;
            }
            await delay(20);
        } while (process.hrtime.bigint() < deadline);
        if (reason === 'observer failed') {
            reason = 'observer timed out';
        }
    } catch (error) {
        reason = 'observer launch or observation failed: ' + String(error);
    }

    let drained: Awaited<ReturnType<typeof job.drain>>;
    try {
        drained = await job.drain();
    } catch (error) {
        unresolvedEvidence = { error: 'Windows observer job drain failed', detail: String(error), start: 'unknown' };
        return inspection('unresolved', unresolvedEvidence);
    }
    const ownership = {
        ...drained,
        childExited: drained.directExited,
        proven: drained.activityProven && drained.handlesReleased,
        activeProcessLimit: checkpointActiveProcessLimit,
        directProbeLimit: windowsCheckpointProbeLimit,
        totalProcessMonitorThreshold,
    };
    const admission = checkpointAdmission(drained);
    if (admission === 'unresolved') {
        unresolvedEvidence = { error: 'Windows observer activity could not be proved stopped', reason, ownership };
        return inspection('unresolved', unresolvedEvidence);
    }
    if (!drained.handlesReleased) {
        reason = 'observer handle cleanup could not be proved';
    }
    if (drained.total > totalProcessMonitorThreshold) {
        reason = 'observer process count exceeded monitoring threshold';
    }

    let observation: Record<string, unknown> = {};
    if (reason === 'complete') {
        try {
            observation = parseObservation(files.result);
        } catch (error) {
            reason = 'observer output was invalid: ' + String(error);
        }
    }
    if (reason !== 'complete') {
        observation = partialCreated ? partialObservation(partial) : {};
    }

    for (const file of transientFiles) {
        try {
            removeCheckpointFile(file.path, file.identity);
        } catch {
            reason = 'observer file cleanup failed';
        }
    }
    if (reason === 'complete' && drained.handlesReleased && drained.directExited && drained.active === 0) {
        nextObservationAllowed = true;
        return inspection(admission, { ...observation, ownership });
    }
    return inspection(admission, { ...observation, incomplete: reason, ownership });
}

