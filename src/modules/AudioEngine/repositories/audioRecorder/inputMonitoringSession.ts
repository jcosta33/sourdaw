import { createHmrPersistentState } from '#/utils/HMR/createHmrPersistentState';

import { parseAudioInputSelection, type AudioInputChannelMode } from '../../models/AudioInputSelection';

/**
 * The selected input a track requested (device + channel mode). `null` is its
 * own key: "no explicit device" in default stereo mode.
 */
export type MonitorCaptureKey = string | null;

/**
 * The hardware device a capture serves. Different channel modes on the same
 * device share one capture and stream.
 */
export type MonitorDeviceKey = string | null;

export type MonitorEdge = {
    channelMode: AudioInputChannelMode;
    destination: AudioNode;
    disconnect: () => void;
};

/** One settled capture: the device stream and the source node feeding its edges. */
export type MonitorCapture = {
    monitorStream: MediaStream;
    monitorSource: MediaStreamAudioSourceNode;
    /** Per-track listening edges: trackId → edge feeding the strip input. */
    monitorEdges: Map<string, MonitorEdge>;
};

type InputMonitoringSession = {
    /** Settled captures keyed by hardware device; one independent capture per device. */
    captures: Map<MonitorDeviceKey, MonitorCapture>;
    /** Full selection each track currently monitors, so an input or channel change updates or releases the old edge. */
    trackKeys: Map<string, MonitorCaptureKey>;
    /** Every in-flight acquisition keyed like its eventual capture, deduped per device. */
    pendingRequests: Map<MonitorDeviceKey, Promise<MediaStream>>;
    /** Counts explicit global teardowns, so an open that outlived one can tell it was cancelled, not refused. */
    teardownEpoch: number;
};

export const inputMonitoringSession = createHmrPersistentState<InputMonitoringSession>(
    // v5: captures are keyed by hardware deviceId and monitorEdges store
    // MonitorEdge records with channelMode and disconnect callbacks.
    'audioEngine.inputMonitoring.v5',
    () => ({
        captures: new Map(),
        trackKeys: new Map(),
        pendingRequests: new Map(),
        teardownEpoch: 0,
    })
);

/** Keep pending admission fences through HMR without replacing an existing capture session. */
export const inputMonitoringAdmissionChecks = createHmrPersistentState<Map<string, () => boolean | 'retain'>>(
    'audioEngine.inputMonitoringAdmission.v1',
    () => new Map()
);

/**
 * Every track interested in one device right now: the edge owners of its
 * settled capture plus the tracks still waiting on its in-flight acquisition.
 */
export function monitorOwnersFor(deviceKey: MonitorDeviceKey): Set<string> {
    const owners = new Set<string>(inputMonitoringSession.captures.get(deviceKey)?.monitorEdges.keys());
    for (const [trackId, monitoredKey] of inputMonitoringSession.trackKeys) {
        if (parseAudioInputSelection(monitoredKey).deviceId === deviceKey) {
            owners.add(trackId);
        }
    }
    return owners;
}
