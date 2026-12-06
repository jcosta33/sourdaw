import { logger } from '#/infra/logger/appLogger';

import { type AudioGraphBackend } from '../../models/AudioGraphBackend';

import { abandonNativeLiveGraphSession } from './abandonNativeLiveGraphSession';
import { describeEngineNotRenderingRefusal } from './describeEngineNotRenderingRefusal';
import { isEngineNotRenderingRefusal } from './engineNotRenderingRefusal';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';

async function retireMonitors(owner: AudioGraphBackend, trackId: string | undefined): Promise<void> {
    if (nativeLiveGraphSession.backend !== owner) {
        return;
    }
    const current = nativeLiveGraphSession.inputMonitorTrackIds;
    const retired = current.filter((id) => trackId === undefined || id === trackId);
    if (retired.length === 0) {
        return;
    }
    const result = await owner.apply({
        schemaVersion: 1,
        commands: retired.map((id) => ({ kind: 'set-track-input-monitoring', trackId: id, enabled: false })),
    });
    if (result.application === 'applied') {
        nativeLiveGraphSession.inputMonitorTrackIds = current.filter((id) => !retired.includes(id));
    } else if (isEngineNotRenderingRefusal(result.reason)) {
        abandonNativeLiveGraphSession(describeEngineNotRenderingRefusal(result.reason));
    } else {
        logger.warn(`[AudioEngine] could not release native input monitoring: ${result.reason}`);
    }
}

export function retireNativeInputMonitoring(trackId?: string): void {
    const owner = nativeLiveGraphSession.backend;
    const held = nativeLiveGraphSession.inputMonitorTrackIds;
    if (!owner || held.length === 0 || (trackId !== undefined && !held.includes(trackId))) {
        return;
    }
    void queueOnNativeLiveGraphSession(() => retireMonitors(owner, trackId)).catch((cause: unknown) => {
        logger.error(new Error('Could not release native input monitoring', { cause }));
    });
}
