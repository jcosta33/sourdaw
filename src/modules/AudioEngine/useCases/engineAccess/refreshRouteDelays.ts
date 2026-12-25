import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { readInputMonitoringTrackIds } from '../../repositories/audioRecorder/readInputMonitoringTrackIds';
import { deriveAutoMonitorEdge } from '../audioRecorder/deriveAutoInputMonitoring';
import {
    getOutputRouteDelaySeconds,
    getSendRouteDelaySeconds,
} from '../latencyCompensation/compensation/getRouteDelay';

import { readAudioEngine } from './readAudioEngine';

import type { AudioEngine } from '../../models/AudioEngineState';

export function isTrackInputMonitoringActive(
    track: Pick<Track, 'id' | 'kind' | 'inputMonitoring' | 'armed'>,
    transport: { isPlaying: boolean; isRecording: boolean },
    activeMonitorIds: ReadonlySet<string>
): boolean {
    if (activeMonitorIds.has(track.id) || track.inputMonitoring === 'on') {
        return true;
    }
    return (
        track.kind === 'audio' &&
        deriveAutoMonitorEdge({
            inputMonitoring: track.inputMonitoring,
            armed: track.armed,
            isPlaying: transport.isPlaying,
            isRecording: transport.isRecording,
        }) === 'open'
    );
}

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

    const shouldBypass = (trackId: string, nativeCarried: boolean): boolean => {
        if (nativeCarried) {
            return true;
        }
        const track = tracksById.get(trackId);
        if (!track) {
            return activeMonitorIds.has(trackId);
        }
        return isTrackInputMonitoringActive(track, transport, activeMonitorIds);
    };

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
