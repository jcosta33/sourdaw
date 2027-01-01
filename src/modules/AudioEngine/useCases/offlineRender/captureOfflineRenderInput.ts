import { modulationStore } from '#/modules/Automation/stores';

import { getAudioDeviceRuntimeSink, type CapturedOfflineInstrument } from '../../engine/audioDeviceRuntimeSink';
import { createExportError } from '../../errors/ExportError';
import { capturesNativeCalibration } from '../deviceCapabilities/capturesNativeCalibration';
import { projectDeviceForNativeBody } from '../livePlayback/projectDeviceForNativeBody';

import { captureOfflineRenderRuntimeInput } from './captureOfflineRenderRuntimeInput';
import { captureOfflineSchedulingInput } from './captureOfflineSchedulingInput';
import { type OfflineRenderProjectSource, type OfflineRenderRuntimeSource } from './OfflineRenderSource';
import { refuseUnsupportedClapAuxReturn } from './refuseUnsupportedClapAuxReturn';
import { requiresOfflineGrinderNeuralHydration } from './requiresOfflineGrinderNeuralHydration';
import { resolveHistoryAwareRenderContext } from './resolveHistoryAwareRenderContext';
import { type OfflineRenderOptions } from './types';

function captureNativeDeviceProjection(
    device: Parameters<typeof projectDeviceForNativeBody>[0],
    sink: ReturnType<typeof getAudioDeviceRuntimeSink>,
    calibrationByDevice: ReadonlyMap<string, Readonly<Record<string, number>> | null>,
    projectOnly: boolean
): ReturnType<typeof projectDeviceForNativeBody> | null {
    // A Grinder carrying digest words or a legacy imported scalar profile
    // degrades to Web Audio in `selectOfflineRenderEngine` (#3774), where
    // `prepareOfflineGrinder` restores the neural library asynchronously before
    // resolving the model. Skipping synchronous native projection here avoids
    // crashing on a cold boot (including partial digests on bypassed/muted
    // tracks) before that async restore can run.
    if (requiresOfflineGrinderNeuralHydration(device)) {
        return null;
    }
    return projectDeviceForNativeBody(device, {
        nativeSampleBankKey: sink.nativeSampleBankKey,
        nativeModAssignments: sink.nativeModAssignments,
        projectNativeDeviceState: (input) => {
            if (!capturesNativeCalibration(input.deviceType)) {
                return sink.projectNativeDeviceState(input);
            }
            const calibration = calibrationByDevice.get(input.deviceId) ?? null;
            if (!projectOnly) {
                return calibration;
            }
            return sink.projectNativeDeviceState({ ...input, projectOnly: true, calibration });
        },
    });
}

function captureTrackDevices(
    tracks: readonly { devices: readonly Parameters<typeof projectDeviceForNativeBody>[0][] }[],
    projectOnly: boolean,
    calibrationByDevice: ReadonlyMap<string, Readonly<Record<string, number>> | null>,
    sink: ReturnType<typeof getAudioDeviceRuntimeSink>
) {
    const instruments = new Map<string, CapturedOfflineInstrument>();
    const nativeDevices = new Map<string, ReturnType<typeof projectDeviceForNativeBody>>();
    for (const track of tracks) {
        for (const device of track.devices) {
            let setupSource: Parameters<typeof sink.captureOfflineInstrument>[1];
            if (projectOnly) {
                setupSource = { projectOnly: true, calibration: calibrationByDevice.get(device.id) ?? null };
            }
            instruments.set(device.id, sink.captureOfflineInstrument(device, setupSource));
            const nativeDevice = captureNativeDeviceProjection(device, sink, calibrationByDevice, projectOnly);
            if (nativeDevice) {
                nativeDevices.set(device.id, nativeDevice);
            }
        }
    }
    return { instruments, nativeDevices };
}

function captureRenderContext(options: OfflineRenderOptions, project: OfflineRenderProjectSource | undefined) {
    const sampleRate = options.sampleRate ?? 44_100;
    const resolved = resolveHistoryAwareRenderContext(
        { ...options, sampleRate, startBeat: options.startBeat ?? 0, tailSeconds: options.tailSeconds ?? 0 },
        project
    );
    const context = resolved.renderContext;
    const renderContext = {
        ...context,
        ...structuredClone({
            tracks: context.tracks,
            midi: context.midi,
            transport: context.transport,
            changes: context.changes,
        }),
    };
    return { resolved, renderContext, sampleRate };
}

/** Capture every project-dependent render input synchronously, before backend discovery or device I/O. */
export function captureOfflineRenderInput(
    options: OfflineRenderOptions,
    source?: { project: OfflineRenderProjectSource; runtime?: OfflineRenderRuntimeSource }
) {
    if (!Number.isFinite(options.durationBeats) || options.durationBeats <= 0) {
        throw createExportError(
            `Invalid export duration: ${options.durationBeats} beats. Project may have no clips or corrupt clip data.`
        );
    }
    const project = source === undefined ? undefined : structuredClone(source.project);
    const { resolved, renderContext, sampleRate } = captureRenderContext(options, project);
    refuseUnsupportedClapAuxReturn(renderContext.tracks, project);
    const tracks = renderContext.tracks?.tracks ?? [];
    const runtime = source?.runtime ?? captureOfflineRenderRuntimeInput(tracks, { projectOnly: project !== undefined });
    const sink = getAudioDeviceRuntimeSink();
    const { instruments, nativeDevices } = captureTrackDevices(
        tracks,
        project !== undefined,
        runtime.calibrationByDevice,
        sink
    );
    return {
        ...resolved,
        renderContext,
        sampleRate,
        scheduling: {
            ...captureOfflineSchedulingInput(tracks, project, runtime),
            modulators: structuredClone(options.modulators ?? modulationStore.value?.modulators ?? []),
        },
        soloMode: runtime.soloMode,
        instruments,
        nativeDevices,
        loadedExternalInstanceIds: new Set(runtime.loadedExternalInstanceIds),
        acquireNativeSampleBank: sink.acquireNativeSampleBank,
    };
}
