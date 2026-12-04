import { getAudioContext } from '../../engineAccess/getAudioContext';

import { externalLatencyRegistry } from './externalLatencyRegistry';
import {
    EXTERNAL_PLUGIN_DEVICE_TYPE,
    getFixedDeviceLatencyMs,
    SIDECHAIN_COMPRESSOR_DEVICE_TYPE,
} from './getFixedDeviceLatencyMs';

type AudioContextLatencyShape = {
    sampleRate?: number;
};

function engineSampleRate(): number {
    const context: AudioContextLatencyShape = getAudioContext();
    return context.sampleRate ?? 48000;
}

/**
 * What one device costs the Web Audio graph, in milliseconds, as the live
 * session sees it: the device's last report first, then its fixed figure
 * (`getFixedDeviceLatencyMs`). An offline render reads only the fixed figure.
 *
 * An `external-plugin` device costs nothing (#3564). The native engine hosts
 * and sounds the plugin; what stands in its place in the Web Audio chain is a
 * unity gain pass-through, and a pass-through delays no sample. Neither the
 * plugin's own reported latency nor the bridge round trip belongs here any
 * more — both described audio that used to leave this process and come back,
 * and none does. Compensating for a delay the graph no longer has would push
 * every other device on the strip late by exactly that figure.
 *
 * The plugin's real latency is compensated where the plugin actually sounds:
 * the native engine aligns it against every route summing beside it, in frames
 * of the device's own clock. Reporting it here as well would compensate it
 * twice.
 */
export function getDeviceLatencyMs(deviceId: string, deviceType: string, sampleRate?: number): number {
    if (deviceType === EXTERNAL_PLUGIN_DEVICE_TYPE) {
        return 0;
    }

    const reported = externalLatencyRegistry.get(deviceId);
    if (reported !== undefined) {
        return reported;
    }

    // The engine's rate is only worth asking for when the figure depends on it.
    const rate = sampleRate ?? (deviceType === SIDECHAIN_COMPRESSOR_DEVICE_TYPE ? engineSampleRate() : 0);
    return getFixedDeviceLatencyMs(deviceType, rate);
}
