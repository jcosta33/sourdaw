import { logger } from '#/infra/logger/appLogger';

import { type AudioGraphBackend, type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { abandonNativeLiveGraphSession } from './abandonNativeLiveGraphSession';
import { claimCarriedStrips } from './claimCarriedStrips';
import { describeEngineNotRenderingRefusal } from './describeEngineNotRenderingRefusal';
import { isEngineNotRenderingRefusal } from './engineNotRenderingRefusal';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { waitForNativeMonitorFence } from './waitForNativeMonitorFence';

type Retirement = { owner: AudioGraphBackend; mode: 'disable' | 'retarget' };
const pending = new Map<string | undefined, Retirement>();
const RETRY_MS = 100;

function hasNativeInputMonitor(trackId: string): boolean {
    const owner = nativeLiveGraphSession.backend;
    return (
        owner !== null &&
        nativeLiveGraphSession.inputMonitorTrackIds.includes(trackId) &&
        pending.get(trackId)?.owner !== owner &&
        pending.get(undefined)?.owner !== owner
    );
}

function eligibleTracks(trackId: string | undefined, mode: Retirement['mode']): readonly string[] {
    const held = nativeLiveGraphSession.inputMonitorTrackIds;
    if (trackId === undefined) {
        return held;
    }
    if (held.includes(trackId) || (mode === 'retarget' && nativeLiveGraphSession.carriedStripIds.has(trackId))) {
        return [trackId];
    }
    return [];
}

function retireCommand(trackId: string, mode: Retirement['mode']): AudioGraphCommand {
    if (mode === 'retarget') {
        return { kind: 'release-track-input-carrier', trackId };
    }
    return { kind: 'set-track-input-monitoring', trackId, enabled: false };
}

function withoutRetired(source: ReadonlySet<string>, retired: ReadonlySet<string>): Set<string> {
    const remaining = new Set(source);
    for (const id of retired) {
        remaining.delete(id);
    }
    return remaining;
}

function restoreWebCarriers(retired: ReadonlySet<string>): void {
    const remaining = withoutRetired(nativeLiveGraphSession.carriedStripIds, retired);
    claimCarriedStrips(remaining);
    const programme = nativeLiveGraphSession.clipProgrammeSource;
    if (programme) {
        nativeLiveGraphSession.clipProgrammeSource = {
            ...programme,
            scheduledStripIds: withoutRetired(programme.scheduledStripIds, retired),
        };
    }
    if (remaining.size === 0) {
        nativeLiveGraphSession.programmeCarrier = false;
        nativeLiveGraphSession.audibleCarrier = false;
    }
}

async function retireMonitors(request: Retirement, trackId: string | undefined): Promise<boolean> {
    const { owner, mode } = request;
    if (nativeLiveGraphSession.backend !== owner) {
        return true;
    }
    const current = nativeLiveGraphSession.inputMonitorTrackIds;
    const retired = eligibleTracks(trackId, mode);
    if (retired.length === 0) {
        return true;
    }
    const result = await owner.apply({
        schemaVersion: 1,
        commands: retired.map((id) => retireCommand(id, mode)),
    });
    if (result.application !== 'applied') {
        if (isEngineNotRenderingRefusal(result.reason)) {
            abandonNativeLiveGraphSession(describeEngineNotRenderingRefusal(result.reason));
            return true;
        }
        logger.warn(`[AudioEngine] native input revocation is pending: ${result.reason}`);
        return false;
    }
    if (request.mode !== mode) {
        return false;
    }
    if (mode === 'retarget') {
        const witnessed = await waitForNativeMonitorFence(
            result,
            () => nativeLiveGraphSession.backend === owner,
            () => true
        );
        if (!witnessed) {
            return false;
        }
        restoreWebCarriers(new Set(retired));
    }
    nativeLiveGraphSession.inputMonitorTrackIds = current.filter((id) => !retired.includes(id));
    return true;
}

function scheduleRetirement(trackId: string | undefined, request: Retirement): void {
    function settle(done: boolean): void {
        if (pending.get(trackId) !== request) {
            return;
        }
        if (done || request.owner !== nativeLiveGraphSession.backend) {
            pending.delete(trackId);
            return;
        }
        setTimeout(() => scheduleRetirement(trackId, request), RETRY_MS);
    }
    void queueOnNativeLiveGraphSession(() => retireMonitors(request, trackId)).then(settle, (error: unknown) => {
        logger.error(new Error('Could not release native input monitoring', { cause: error }));
        settle(false);
    });
}

export function retireNativeInputMonitoring(
    trackId?: string,
    mode: Retirement['mode'] | 'renew-default' = 'disable'
): void {
    if (mode === 'renew-default') {
        if (trackId === undefined || hasNativeInputMonitor(trackId)) {
            return;
        }
        mode = 'retarget';
    }
    const owner = nativeLiveGraphSession.backend;
    if (!owner || eligibleTracks(trackId, mode).length === 0) {
        return;
    }
    const current = pending.get(trackId);
    if (current?.owner === owner) {
        if (mode === 'retarget') {
            current.mode = mode;
        }
        return;
    }
    const request = { owner, mode };
    pending.set(trackId, request);
    scheduleRetirement(trackId, request);
}
