import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { runAllEffects } from '#/utils/runEffects';

import { type AudioEngine } from '../../models/AudioEngineState';
import { parseAudioInputSelection, type AudioInputChannelMode } from '../../models/AudioInputSelection';
import { AudioEngineToken } from '../../stores/audioEngineToken';

import {
    inputMonitoringAdmissionChecks,
    inputMonitoringSession,
    monitorOwnersFor,
    type MonitorCapture,
    type MonitorDeviceKey,
} from './inputMonitoringSession';
import { releaseMonitorCapture } from './releaseMonitorCapture';
import { releaseTrackMonitorEdge } from './releaseTrackMonitorEdge';
import { stopStreamTracks } from './stopStreamTracks';
import { stopTrackInputMonitoring } from './stopTrackInputMonitoring';

/**
 * Gives one track a listening edge from the capture of its selected input.
 *
 * Captures are keyed by selected input, so two tracks recording different
 * devices never share a source: each key owns its own stream, source node and
 * edge map. A track changing input releases its old edge and ownership first,
 * so a track asked for a different key is never handed another key's source.
 * Edges are per track within a key — the first interested track acquires the
 * device and every later track only adds an edge from the same source, so
 * stopping one track's monitoring can never disconnect another. Idempotent per
 * track and key — a track already monitoring this key only re-ensures its edge.
 */
export const startInputMonitoring = inject({ audioEngine: AudioEngineToken })(
    ({ audioEngine }) =>
        async function startInputMonitoring(
            trackId: string,
            inputId: string | null = null,
            isCurrent?: () => boolean | 'retain'
        ): Promise<boolean> {
            if (isCurrent && !isCurrent()) {
                return false;
            }
            if (isCurrent) {
                inputMonitoringAdmissionChecks.set(trackId, isCurrent);
            } else {
                inputMonitoringAdmissionChecks.delete(trackId);
            }
            const { deviceId: deviceKey, channelMode } = parseAudioInputSelection(inputId);
            const previousSelection = inputMonitoringSession.trackKeys.get(trackId);
            const selectionChanged = previousSelection !== undefined && previousSelection !== inputId;
            try {
                if (selectionChanged) {
                    const previousDeviceKey = parseAudioInputSelection(previousSelection).deviceId;
                    inputMonitoringSession.trackKeys.delete(trackId);
                    if (previousDeviceKey !== deviceKey) {
                        releaseTrackMonitorEdge(trackId, previousSelection);
                    }
                }
                inputMonitoringSession.trackKeys.set(trackId, inputId);
                const capture = inputMonitoringSession.captures.get(deviceKey);
                if (capture) {
                    if (isCurrent?.() === 'retain') {
                        if (selectionChanged) {
                            disconnectRetainedEdge(capture, trackId);
                        }
                    } else {
                        // Also re-ensures an existing owner's edge against HMR strip replacement.
                        connectMonitorEdge(audioEngine, trackId, capture, channelMode);
                    }
                    return true;
                }
                const request = beginCaptureAcquisition(audioEngine, deviceKey);
                await request.catch(() => null);
                // The capture settlement connected every owner still interested in this selection.
                return (
                    inputMonitoringSession.trackKeys.get(trackId) === inputId &&
                    inputMonitoringSession.captures.has(deviceKey)
                );
            } catch (error) {
                try {
                    stopTrackInputMonitoring(trackId);
                } catch (cleanupError) {
                    logger.error(
                        new Error(`Failed to release input monitoring on track ${trackId}`, { cause: cleanupError })
                    );
                }
                logger.error(new Error(`Failed to connect input monitoring on track ${trackId}`, { cause: error }));
                return false;
            }
        }
);

/**
 * Begins one capture request per key and decides its fate at settlement:
 * remaining interested owners adopt the late stream, while a superseded grant
 * — every owner stopped before it resolved, or an explicit teardown replaced
 * the request — is released exactly once and never becomes a source or an edge.
 * Ownership is read from the session at settlement, never captioned on the
 * request, so an owner that left or arrived before the grant is decided by the
 * interest that exists then.
 */
function beginCaptureAcquisition(engine: AudioEngine, key: MonitorDeviceKey): Promise<MediaStream> {
    const existing = inputMonitoringSession.pendingRequests.get(key);
    if (existing) {
        return existing;
    }
    const request = navigator.mediaDevices.getUserMedia({ audio: deviceConstraints(key) });
    inputMonitoringSession.pendingRequests.set(key, request);
    void request.then(
        (stream) => {
            const ownsRequest = inputMonitoringSession.pendingRequests.get(key) === request;
            try {
                settleCaptureGrant(engine, key, request, stream);
            } catch (error) {
                releaseFailedCaptureGrant(key, stream, error, ownsRequest);
            }
        },
        () => {
            refuseCaptureGrant(key, request);
        }
    );
    return request;
}

/** A failed graph attachment still owns a granted device until its terminal cleanup completes. */
function releaseFailedCaptureGrant(
    key: MonitorDeviceKey,
    stream: MediaStream,
    error: unknown,
    ownsRequest: boolean
): void {
    const capture = inputMonitoringSession.captures.get(key);
    const ownsCapture = capture?.monitorStream === stream;
    if (ownsRequest && !inputMonitoringSession.pendingRequests.has(key) && (!capture || ownsCapture)) {
        for (const trackId of monitorOwnersFor(key)) {
            inputMonitoringSession.trackKeys.delete(trackId);
            inputMonitoringAdmissionChecks.delete(trackId);
        }
    }
    try {
        if (capture && ownsCapture) {
            capture.monitorEdges.clear();
            releaseMonitorCapture(key);
        } else {
            stopStreamTracks(stream);
        }
    } catch (cleanupError) {
        logger.error(new Error('Failed to release granted input monitoring', { cause: cleanupError }));
    }
    logger.error(new Error('Failed to attach granted input monitoring', { cause: error }));
}

/** Adopts a granted stream, or releases a superseded one exactly once. */
function settleCaptureGrant(
    engine: AudioEngine,
    key: MonitorDeviceKey,
    request: Promise<MediaStream>,
    stream: MediaStream
): void {
    if (inputMonitoringSession.pendingRequests.get(key) !== request) {
        stopSupersededCaptureStream(stream);
        return;
    }
    inputMonitoringSession.pendingRequests.delete(key);
    const interested = monitorOwnersFor(key);
    for (const trackId of interested) {
        const isCurrent = inputMonitoringAdmissionChecks.get(trackId);
        if (isCurrent && !isCurrent()) {
            interested.delete(trackId);
            inputMonitoringSession.trackKeys.delete(trackId);
            inputMonitoringAdmissionChecks.delete(trackId);
        }
    }
    if (interested.size === 0) {
        stopSupersededCaptureStream(stream);
        return;
    }
    const capture: MonitorCapture = {
        monitorStream: stream,
        monitorSource: engine.context.createMediaStreamSource(stream),
        monitorEdges: new Map(),
    };
    inputMonitoringSession.captures.set(key, capture);
    for (const trackId of interested) {
        if (inputMonitoringAdmissionChecks.get(trackId)?.() === 'retain') {
            continue;
        }
        try {
            const { channelMode } = parseAudioInputSelection(inputMonitoringSession.trackKeys.get(trackId));
            connectMonitorEdge(engine, trackId, capture, channelMode);
        } catch (error) {
            inputMonitoringSession.trackKeys.delete(trackId);
            inputMonitoringAdmissionChecks.delete(trackId);
            logger.error(new Error(`Failed to attach granted input monitoring on track ${trackId}`, { cause: error }));
        }
    }
    if (monitorOwnersFor(key).size === 0) {
        try {
            releaseMonitorCapture(key);
        } catch (error) {
            logger.error(new Error('Failed to release unattached input monitoring', { cause: error }));
        }
    }
}

function stopSupersededCaptureStream(stream: MediaStream): void {
    try {
        stopStreamTracks(stream);
    } catch (error) {
        logger.error(new Error('Failed to release granted input monitoring', { cause: error }));
    }
}

/** Drops this key's pending interest so a later start acquires afresh. */
function refuseCaptureGrant(key: MonitorDeviceKey, request: Promise<MediaStream>): void {
    if (inputMonitoringSession.pendingRequests.get(key) !== request) {
        return;
    }
    inputMonitoringSession.pendingRequests.delete(key);
    for (const trackId of monitorOwnersFor(key)) {
        inputMonitoringSession.trackKeys.delete(trackId);
        inputMonitoringAdmissionChecks.delete(trackId);
    }
}

function disconnectRetainedEdge(capture: MonitorCapture, trackId: string): void {
    const existingEdge = capture.monitorEdges.get(trackId);
    if (!existingEdge) {
        return;
    }
    capture.monitorEdges.delete(trackId);
    existingEdge.disconnect();
}

function connectMonitorEdge(
    engine: AudioEngine,
    trackId: string,
    capture: MonitorCapture,
    channelMode: AudioInputChannelMode
): void {
    // Reconnect to the current strip: HMR can replace strips under a live edge.
    const strip = engine.ensureTrackStrip(trackId);
    const previous = capture.monitorEdges.get(trackId);
    if (channelMode === 'stereo') {
        if (previous && (previous.destination !== strip.gainNode || previous.channelMode !== 'stereo')) {
            capture.monitorEdges.delete(trackId);
            previous.disconnect();
        }
        capture.monitorSource.connect(strip.gainNode);
        capture.monitorEdges.set(trackId, {
            channelMode: 'stereo',
            destination: strip.gainNode,
            disconnect: () => capture.monitorSource.disconnect(strip.gainNode),
        });
        return;
    }
    if (previous) {
        capture.monitorEdges.delete(trackId);
        previous.disconnect();
    }
    const channelIndex = channelMode === 'mono-2' ? 1 : 0;
    const splitter = engine.context.createChannelSplitter(2);
    const merger = engine.context.createChannelMerger(2);
    capture.monitorSource.connect(splitter);
    splitter.connect(merger, channelIndex, 0);
    splitter.connect(merger, channelIndex, 1);
    merger.connect(strip.gainNode);
    capture.monitorEdges.set(trackId, {
        channelMode,
        destination: strip.gainNode,
        disconnect: () =>
            runAllEffects([
                () => capture.monitorSource.disconnect(splitter),
                () => splitter.disconnect(),
                () => merger.disconnect(),
            ]),
    });
}

function deviceConstraints(deviceId: MonitorDeviceKey): MediaTrackConstraints {
    const audioConstraints: MediaTrackConstraints = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 2 },
    };
    if (deviceId) {
        audioConstraints.deviceId = { exact: deviceId };
    }
    return audioConstraints;
}
