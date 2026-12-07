import { trackStore } from '#/modules/Arrangement/stores';
import { captureExternalPluginAttachment } from '#/modules/PluginHost/useCases';

import { type AudioGraphApplyResult, type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { readNativeEngineIncarnation } from '../../repositories/nativeEngineIncarnation';
import { type createNativeLiveGraphBackend } from '../../repositories/nativeGraph/createNativeLiveGraphBackend';
import {
    nativeClapDetectorStatusStore,
    type NativeClapDetectorStatus,
} from '../../stores/nativeClapDetectorStatusStore';

import { type captureSavedClapDetectorStart } from './captureSavedClapDetectorStart';
import { reportAttachedPlugins } from './reportAttachedPlugins';
import { waitForNativeMonitorFence } from './waitForNativeMonitorFence';

type SavedDetectorStart = NonNullable<ReturnType<typeof captureSavedClapDetectorStart>>;

type DetectorStartResult =
    | Readonly<{ outcome: 'dry' }>
    | Readonly<{ outcome: 'connected'; isCurrent: () => boolean; settleRoll: (parkedReason: string | null) => void }>
    | Readonly<{ outcome: 'declined'; reason: string }>;

const ROUTE_CHANGED = 'Saved CLAP detector route or attachment changed before playback';

export async function stageSavedClapDetector(input: {
    capture: SavedDetectorStart;
    result: Extract<AudioGraphApplyResult, { application: 'applied' }>;
    commands: readonly AudioGraphCommand[];
    backend: ReturnType<typeof createNativeLiveGraphBackend>;
}): Promise<DetectorStartResult> {
    const { capture, result, commands, backend } = input;
    const { route } = capture;
    const { sourceChannel, pluginId, descriptorId, portId } = route.clapDetector;

    function publishStatus(state: NativeClapDetectorStatus['state'], reason?: string): void {
        if (capture.ownsRoute()) {
            nativeClapDetectorStatusStore.set({ routeId: route.id, state, ...(reason ? { reason } : {}) });
        }
    }

    function unavailable(reason: string): DetectorStartResult {
        publishStatus('unavailable', reason);
        return { outcome: 'dry' };
    }

    if (!capture.ownsStart()) {
        return { outcome: 'declined', reason: ROUTE_CHANGED };
    }
    if (!capture.ownsRoute()) {
        return { outcome: 'dry' };
    }

    const target = commands
        .flatMap((command) => {
            if (
                (command.kind === 'create-track-strip' && command.trackId === route.targetTrackId) ||
                (command.kind === 'create-bus-strip' && command.busId === route.targetTrackId)
            ) {
                return command.devices;
            }
            return [];
        })
        .find((device) => device.id === route.targetDeviceId);
    const instanceId = target?.externalInstanceId;
    const incarnation = readNativeEngineIncarnation(result.engineIncarnation);
    if (target?.type !== 'external-plugin' || target.externalPluginId !== pluginId || !instanceId || !incarnation) {
        return unavailable('The saved CLAP effect is absent from the native track');
    }
    const installed = result.reports.some(
        (report) => report.id === route.targetTrackId && report.deviceIds.includes(route.targetDeviceId)
    );
    const scheduled = commands.some(
        (command) => command.kind === 'schedule-clip' && command.playback.trackId === route.sourceTrackId
    );
    const stillAttached = captureExternalPluginAttachment(instanceId);
    if (!installed || !scheduled || !stillAttached) {
        return unavailable('The native graph has no sounding CLAP effect or scheduled key source for this route');
    }

    const sourceExists = () => trackStore.value?.tracks.some((track) => track.id === route.sourceTrackId) === true;

    function ownsAttachment(): boolean {
        const tracks = trackStore.value?.tracks;
        const device = tracks
            ?.find((track) => track.id === route.targetTrackId)
            ?.devices.find((candidate) => candidate.id === route.targetDeviceId);
        return (
            capture.ownsRoute() &&
            sourceExists() &&
            device?.type === 'external-plugin' &&
            device.externalPluginId === pluginId &&
            device.externalInstanceId === instanceId &&
            stillAttached?.() === true
        );
    }

    if (!ownsAttachment()) {
        return unavailable(ROUTE_CHANGED);
    }
    publishStatus('waiting');
    let stoppedFence: number | undefined;
    const witnessed = await waitForNativeMonitorFence(result, ownsAttachment, (position) => {
        if (position.playing || !Number.isSafeInteger(position.batchesApplied)) {
            return false;
        }
        stoppedFence = position.batchesApplied;
        return true;
    });
    if (!capture.ownsStart() || !sourceExists()) {
        publishStatus('unavailable', ROUTE_CHANGED);
        return { outcome: 'declined', reason: ROUTE_CHANGED };
    }
    if (!witnessed || stoppedFence === undefined || !ownsAttachment()) {
        return unavailable('The stopped native graph or CLAP attachment could not be verified');
    }

    try {
        const admitted = await backend.applyClapDetector({
            command: {
                kind: 'connect-clap-detector',
                sourceStripId: route.sourceTrackId,
                sourceChannel,
                target: {
                    deviceId: route.targetDeviceId,
                    instanceId,
                    engineIncarnation: incarnation,
                    portId,
                    projectEndpoint: { trackId: route.targetTrackId, descriptorId, stoppedFence },
                },
            },
            validate: () => {
                if (!ownsAttachment()) {
                    throw new Error(ROUTE_CHANGED);
                }
            },
        });
        reportAttachedPlugins(admitted);
        if (admitted.acceptance === 'rejected') {
            if (!capture.ownsStart() || !sourceExists()) {
                publishStatus('unavailable', ROUTE_CHANGED);
                return { outcome: 'declined', reason: ROUTE_CHANGED };
            }
            publishStatus('refused', admitted.reason);
            return { outcome: 'dry' };
        }
        if (
            admitted.application !== 'applied' ||
            admitted.engineIncarnation !== incarnation ||
            !Number.isSafeInteger(admitted.admittedBatch) ||
            (admitted.admittedBatch ?? 0) <= stoppedFence ||
            !ownsAttachment()
        ) {
            publishStatus('refused', ROUTE_CHANGED);
            return { outcome: 'declined', reason: ROUTE_CHANGED };
        }
        return {
            outcome: 'connected',
            isCurrent: ownsAttachment,
            settleRoll: (parkedReason) => {
                if (!ownsAttachment()) {
                    publishStatus('unavailable', ROUTE_CHANGED);
                } else if (parkedReason !== null) {
                    publishStatus('refused', parkedReason);
                } else {
                    publishStatus('connected');
                }
            },
        };
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        publishStatus('refused', reason);
        return { outcome: 'declined', reason };
    }
}
