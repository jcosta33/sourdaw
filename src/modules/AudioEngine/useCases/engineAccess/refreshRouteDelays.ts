import { trackStore } from '#/modules/Arrangement/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { readInputMonitoringTrackIds } from '../../repositories/audioRecorder/readInputMonitoringTrackIds';
import { getOutputRouteDelaySeconds } from '../latencyCompensation/compensation/getOutputRouteDelaySeconds';
import { getSendRouteDelaySeconds } from '../latencyCompensation/compensation/getSendRouteDelaySeconds';

import { isTrackInputMonitoringActive } from './isTrackInputMonitoringActive';
import { readAudioEngine } from './readAudioEngine';

import type { AudioEngine } from '../../models/AudioEngineState';

/**
 * Re-resolve and apply PDC route delays across every live track output and
 * send edge. Strips carried by the native engine or actively monitoring live
 * input always receive zero Web route delay so they are never double-delayed
 * or heard late.
 */
export function refreshRouteDelays(engine?: AudioEngine): void {
    const targetEngine = engine ?? readAudioEngine();
    if (!targetEngine.refreshRouteDelays) {
        return;
    }
    const tracks = trackStore.value?.tracks ?? [];
    const tracksById = new Map(tracks.map((track) => [track.id, track]));
    const transport = transportStore.value ?? defaultTransportState;
    const activeMonitorIds = new Set(readInputMonitoringTrackIds());

    function shouldBypass(trackId: string, nativeCarried: boolean): boolean {
        if (nativeCarried) {
            return true;
        }
        const track = tracksById.get(trackId);
        if (!track) {
            return activeMonitorIds.has(trackId);
        }
        return isTrackInputMonitoringActive(track, transport, activeMonitorIds);
    }

    targetEngine.refreshRouteDelays(({ sampleRate }) => ({
        crossfade: transport.isPlaying,
        outputDelaySeconds: (trackId, nativeCarried) =>
            getOutputRouteDelaySeconds(trackId, sampleRate, {
                bypass: shouldBypass(trackId, nativeCarried),
            }),
        sendDelaySeconds: (sourceTrackId, busId, nativeCarried) =>
            getSendRouteDelaySeconds(sourceTrackId, busId, sampleRate, {
                bypass: shouldBypass(sourceTrackId, nativeCarried),
            }),
    }));
}
