/**
 * Publish the native engine's Fermenter readings into the panel's telemetry
 * store, for the devices this session is the audible carrier of.
 *
 * The reading arrives on the transport poll rather than over a port: a native
 * body has no `MessagePort` to post from, and the renderer already reads this
 * payload once per animation frame, which is the rate a meter is painted at.
 * So the poll carries `fermenterTelemetry` keyed by device id for every
 * Fermenter device the engine holds, and this is where that map is filtered
 * down to the devices whose reading the musician is actually hearing
 * ({@link isNativeDeviceTelemetryOwned}).
 *
 * Every poll hands the store a complete replacement map. An empty map is what
 * clears the previous native source: a stopped engine, a shadowed session, a
 * device that left the graph and one added before its native body exists must
 * not leave the meter lit or a stale voice count on the panel. The publish is
 * therefore not gated on `reading.playing`, because a parked transport still
 * publishes fresh zeros that end the previous reading.
 */

import { getAudioDeviceRuntimeSink } from '../../engine/audioDeviceRuntimeSink';

import { isNativeDeviceTelemetryOwned } from './isNativeDeviceTelemetryOwned';

import type { FermenterTelemetryData } from '../../engine/FermenterNode';
import type { EngineTransportPosition, NativeFermenterReading } from '../../models/EngineTransportPosition';

function projectNativeReading(reading: NativeFermenterReading): FermenterTelemetryData {
    return {
        peakL: reading.peakL,
        peakR: reading.peakR,
        scopeBuffer: new Float32Array(reading.scope),
        activeVoices: reading.activeVoices,
    };
}

export function publishNativeFermenterTelemetry(reading: EngineTransportPosition): void {
    const sink = getAudioDeviceRuntimeSink();
    const owned: Record<string, FermenterTelemetryData> = {};
    if (reading.running) {
        for (const [deviceId, telemetry] of Object.entries(reading.fermenterTelemetry ?? {})) {
            if (!isNativeDeviceTelemetryOwned(deviceId)) {
                continue;
            }
            owned[deviceId] = projectNativeReading(telemetry);
        }
    }
    sink.updateNativeFermenterTelemetry(owned);
}
