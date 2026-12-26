import { readAudioEngine } from './readAudioEngine';
import { refreshRouteDelays } from './refreshRouteDelays';

import type { AudioEngine } from '../../models/AudioEngineState';

/**
 * Refresh route delays when an AudioEngine has been registered; no-op when
 * running outside a live engine container (for example pure latency unit tests).
 */
export function tryRefreshRouteDelays(): void {
    let engine: AudioEngine;
    try {
        engine = readAudioEngine();
    } catch (error) {
        if (error instanceof Error && error.message.startsWith('Token not registered:')) {
            return;
        }
        throw error;
    }
    refreshRouteDelays(engine);
}
