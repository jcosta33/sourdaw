import {
    clearRuntimeCachedAudioBuffers,
    disarmRetrospectiveCapture,
    engineAttachmentTracking,
    resetAudioGraph,
} from '#/modules/AudioEngine/useCases';
import { beginProjectSessionPluginRetirement } from '#/modules/PluginHost/useCases';
import { repairRuntimeGraphFromProject, stopPlayback } from '#/modules/Transport/useCases';

import { projectLoadFailureStore } from '../../stores/projectLoadFailureStore';
import { projectStore } from '../../stores/projectStore';

import type { ProjectSessionQuiesceOutcome } from './projectSessionQuiesceOutcome';

type QuiesceRequest = {
    readonly requestId: number;
    readonly promise: Promise<ProjectSessionQuiesceOutcome>;
};

let inFlight: QuiesceRequest | undefined;
let quiescedRequestId: number | undefined;
let cancellationRequestId: number | undefined;
let recovery: Promise<ProjectSessionQuiesceOutcome> | undefined;
let recoveryFailed = false;
let pluginRetirement: Awaited<ReturnType<typeof beginProjectSessionPluginRetirement>> | undefined;

const quarantineFailedRuntime = async (): Promise<void> => {
    try {
        pluginRetirement = await beginProjectSessionPluginRetirement();
    } catch {
        pluginRetirement = undefined;
        return;
    }
    try {
        await pluginRetirement.retire();
    } catch {
        // Terminal remains terminal. Keep the quarantine fence closed even
        // when native bulk retirement itself cannot complete.
    }
    // Retracted whether or not the retirement completed, and for the same
    // reason the fence stays shut: this session's engine is gone either way,
    // and a mirror still claiming its Crumbs instances would have the next
    // topology name instances nothing holds.
    engineAttachmentTracking.read('projectSessionQuiescer').retractEveryAttachment();
};

const repair = async (): Promise<ProjectSessionQuiesceOutcome> => {
    // Reopening keeps the live plugin state the retirement carried, so the
    // rebuild below restores it in place of each plugin's saved chunk.
    pluginRetirement?.reopen();
    pluginRetirement = undefined;
    try {
        await repairRuntimeGraphFromProject();
    } catch {
        recoveryFailed = true;
        // Repair itself could not establish a fresh runtime boundary. Hold the
        // PluginHost admission fence closed until reload replaces this session.
        await quarantineFailedRuntime();
        const projectName = projectStore.value?.name ?? 'this project';
        projectLoadFailureStore.set({
            projectName,
            message: 'Sourdaw could not safely restore the project runtime. Reload the project before continuing.',
        });
    }
    return recoveryFailed ? 'terminal' : 'rejected';
};

const finish = (requestId: number): void => {
    if (inFlight?.requestId === requestId) {
        inFlight = undefined;
    }
    cancellationRequestId = undefined;
};

const retire = async (
    requestId: number,
    beginDestructiveTeardown: () => Promise<boolean>
): Promise<ProjectSessionQuiesceOutcome> => {
    try {
        await stopPlayback();
    } catch {
        finish(requestId);
        return 'rejected';
    }
    let committed: boolean;
    try {
        committed = await beginDestructiveTeardown();
    } catch {
        finish(requestId);
        return 'rejected';
    }
    if (!committed) {
        finish(requestId);
        return 'rejected';
    }
    try {
        if (cancellationRequestId === requestId) {
            return await repair();
        }
        pluginRetirement = await beginProjectSessionPluginRetirement();
        await clearRuntimeCachedAudioBuffers({ retainRuntimeBuffers: true });
        if (cancellationRequestId === requestId) {
            return await repair();
        }
        resetAudioGraph();
        await pluginRetirement.retire();
        engineAttachmentTracking.read('projectSessionQuiescer').retractEveryAttachment();
        if (cancellationRequestId === requestId) {
            return await repair();
        }
        // The session ends committed. A punch arm this renderer set would
        // otherwise outlive it — the engine's ring keeps retaining input audio
        // with no window open until a successor's startup clear (#4752) — so
        // teardown disarms. Sent through the capture request queue, after any
        // arm this session issued, and fire-and-forget: a declined disarm
        // leaves nothing to stop, and the quiesce must not hinge on it.
        disarmRetrospectiveCapture();
        quiescedRequestId = requestId;
        return 'success';
    } catch {
        return await repair();
    } finally {
        finish(requestId);
    }
};

/** Renderer-owned session retirement with correlated cancellation and recovery. */
export const projectSessionQuiescer = {
    request: (
        requestId: number,
        beginDestructiveTeardown: () => Promise<boolean>
    ): Promise<ProjectSessionQuiesceOutcome> => {
        if (quiescedRequestId === requestId) {
            return Promise.resolve('success');
        }
        if (recoveryFailed) {
            return Promise.resolve('terminal');
        }
        if (inFlight !== undefined || recovery !== undefined || quiescedRequestId !== undefined) {
            return Promise.resolve('rejected');
        }
        const promise = retire(requestId, beginDestructiveTeardown);
        inFlight = { requestId, promise };
        return promise;
    },
    releaseAfterWindowDestroy: (): void => {
        if (recoveryFailed) {
            return;
        }
        // The session really ended, so the live plugin state a cancellation
        // would have restored goes with it.
        pluginRetirement?.release();
        pluginRetirement = undefined;
    },
    cancel: async (requestId: number): Promise<ProjectSessionQuiesceOutcome> => {
        if (inFlight?.requestId === requestId) {
            cancellationRequestId = requestId;
            return inFlight.promise;
        }
        if (quiescedRequestId !== requestId || recovery !== undefined) {
            return recoveryFailed ? 'terminal' : 'rejected';
        }
        quiescedRequestId = undefined;
        recovery = repair();
        try {
            return await recovery;
        } finally {
            recovery = undefined;
        }
    },
};
