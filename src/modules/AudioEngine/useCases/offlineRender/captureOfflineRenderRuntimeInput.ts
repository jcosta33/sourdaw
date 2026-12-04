import { soloModeStore, type Track } from '#/modules/Arrangement/stores';
import { externalPluginParameterStore } from '#/modules/PluginHost/stores';

import { getAudioDeviceRuntimeSink } from '../../engine/audioDeviceRuntimeSink';
import { audioBufferCache } from '../../stores/audioBufferCache';
import { capturesNativeCalibration } from '../deviceCapabilities/capturesNativeCalibration';
import { readLoadedExternalInstanceIds } from '../livePlayback/readLoadedExternalInstanceIds';

import { captureFixedDeviceLatencyMs } from './captureFixedDeviceLatencyMs';
import { type OfflineRenderRuntimeSource } from './OfflineRenderSource';

type CaptureOfflineRenderRuntimeOptions = {
    /**
     * The tracks are a supplied document's, not the live project's: per-device
     * state is projected from each device's own record, as a freshly loaded
     * document would project it.
     */
    projectOnly?: boolean;
};

/** Capture runtime facts for the supplied document; PCM is copied when constructing the render input. */
export function captureOfflineRenderRuntimeInput(
    tracks: readonly Track[],
    sampleRate: number,
    { projectOnly = false }: CaptureOfflineRenderRuntimeOptions = {}
): OfflineRenderRuntimeSource {
    const sink = getAudioDeviceRuntimeSink();
    const deviceLatencyMs = captureFixedDeviceLatencyMs(tracks, sampleRate);
    const calibrationByDevice = new Map<string, Readonly<Record<string, number>> | null>();
    for (const track of tracks) {
        for (const device of track.devices) {
            if (capturesNativeCalibration(device.type)) {
                calibrationByDevice.set(
                    device.id,
                    structuredClone(
                        sink.projectNativeDeviceState({
                            deviceId: device.id,
                            deviceType: device.type,
                            deviceState: device.deviceState,
                            projectOnly,
                        })
                    )
                );
            }
        }
    }
    return {
        buffers: audioBufferCache,
        deviceLatencyMs,
        calibrationByDevice,
        loadedExternalInstanceIds: readLoadedExternalInstanceIds(),
        externalPluginParameters: structuredClone(externalPluginParameterStore.value),
        soloMode: soloModeStore.value?.soloMode ?? 'sip',
    };
}
