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
type InstalledTopology = Extract<AudioGraphApplyResult, { application: 'applied' }>;

type DetectorStartResult =
    | Readonly<{ outcome: 'dry' }>
    | Readonly<{ outcome: 'connected'; isCurrent: () => boolean; settleRoll: (parkedReason: string | null) => void }>
    | Readonly<{ outcome: 'declined'; reason: string }>;

type DetectorAttachment = Readonly<{ instanceId: string; incarnation: string; isCurrent: () => boolean }>;

type InstalledDetector =
    | Readonly<{ outcome: 'unavailable'; reason: string }>
    | Readonly<{ outcome: 'installed'; attachment: DetectorAttachment }>;

const ROUTE_CHANGED = 'Saved CLAP detector route or attachment changed before playback';

function publishStatus(capture: SavedDetectorStart, state: NativeClapDetectorStatus['state'], reason?: string): void {
    if (!capture.ownsRoute()) {
        return;
    }
    const status = { routeId: capture.route.id, state };
    if (reason) {
        nativeClapDetectorStatusStore.set({ ...status, reason });
        return;
    }
    nativeClapDetectorStatusStore.set(status);
}

function sourceExists(sourceTrackId: string): boolean {
    return trackStore.value?.tracks.some((track) => track.id === sourceTrackId) === true;
}

function ownsStartWithSource(capture: SavedDetectorStart): boolean {
    return capture.ownsStart() && sourceExists(capture.route.sourceTrackId);
}

function readInstalledDetector(
    capture: SavedDetectorStart,
    result: InstalledTopology,
    commands: readonly AudioGraphCommand[]
): InstalledDetector {
    const { route } = capture;
    const { pluginId } = route.clapDetector;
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
        return { outcome: 'unavailable', reason: 'The saved CLAP effect is absent from the native track' };
    }
    const installed = result.reports.some(
        (report) => report.id === route.targetTrackId && report.deviceIds.includes(route.targetDeviceId)
    );
    const scheduled = commands.some(
        (command) => command.kind === 'schedule-clip' && command.playback.trackId === route.sourceTrackId
    );
    const stillAttached = captureExternalPluginAttachment(instanceId);
    if (!installed || !scheduled || !stillAttached) {
        return {
            outcome: 'unavailable',
            reason: 'The native graph has no sounding CLAP effect or scheduled key source for this route',
        };
    }

    function isCurrent(): boolean {
        const device = trackStore.value?.tracks
            .find((track) => track.id === route.targetTrackId)
            ?.devices.find((candidate) => candidate.id === route.targetDeviceId);
        return (
            capture.ownsRoute() &&
            sourceExists(route.sourceTrackId) &&
            device?.type === 'external-plugin' &&
            device.externalPluginId === pluginId &&
            device.externalInstanceId === instanceId &&
            stillAttached?.() === true
        );
    }

    return { outcome: 'installed', attachment: { instanceId, incarnation, isCurrent } };
}

async function readStoppedDetectorFence(
    result: InstalledTopology,
    ownsAttachment: () => boolean
): Promise<number | undefined> {
    let stoppedFence: number | undefined;
    const witnessed = await waitForNativeMonitorFence(result, ownsAttachment, (position) => {
        if (position.playing || !Number.isSafeInteger(position.batchesApplied)) {
            return false;
        }
        stoppedFence = position.batchesApplied;
        return true;
    });
    if (witnessed) {
        return stoppedFence;
    }
    return undefined;
}

function settleDetectorRoll(
    capture: SavedDetectorStart,
    attachment: DetectorAttachment,
    parkedReason: string | null
): void {
    if (!attachment.isCurrent()) {
        publishStatus(capture, 'unavailable', ROUTE_CHANGED);
        return;
    }
    if (parkedReason !== null) {
        publishStatus(capture, 'refused', parkedReason);
        return;
    }
    publishStatus(capture, 'connected');
}

async function submitDetector(input: {
    backend: ReturnType<typeof createNativeLiveGraphBackend>;
    capture: SavedDetectorStart;
    attachment: DetectorAttachment;
    stoppedFence: number;
}): Promise<DetectorStartResult> {
    const { backend, capture, attachment, stoppedFence } = input;
    const { route } = capture;
    const { sourceChannel, descriptorId, portId } = route.clapDetector;
    const { instanceId, incarnation, isCurrent } = attachment;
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
            validate() {
                if (!isCurrent()) {
                    throw new Error(ROUTE_CHANGED);
                }
            },
        });
        reportAttachedPlugins(admitted);
        if (admitted.acceptance === 'rejected') {
            if (!ownsStartWithSource(capture) || !attachment.isCurrent()) {
                publishStatus(capture, 'unavailable', ROUTE_CHANGED);
                return { outcome: 'declined', reason: ROUTE_CHANGED };
            }
            publishStatus(capture, 'refused', admitted.reason);
            return { outcome: 'dry' };
        }
        if (
            admitted.application !== 'applied' ||
            admitted.engineIncarnation !== incarnation ||
            !Number.isSafeInteger(admitted.admittedBatch) ||
            (admitted.admittedBatch ?? 0) <= stoppedFence ||
            !isCurrent()
        ) {
            publishStatus(capture, 'refused', ROUTE_CHANGED);
            return { outcome: 'declined', reason: ROUTE_CHANGED };
        }
        return {
            outcome: 'connected',
            isCurrent,
            settleRoll: (parkedReason) => settleDetectorRoll(capture, attachment, parkedReason),
        };
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        publishStatus(capture, 'refused', reason);
        return { outcome: 'declined', reason };
    }
}

export async function stageSavedClapDetector(input: {
    capture: SavedDetectorStart;
    result: InstalledTopology;
    commands: readonly AudioGraphCommand[];
    backend: ReturnType<typeof createNativeLiveGraphBackend>;
}): Promise<DetectorStartResult> {
    const { capture, result, commands, backend } = input;
    if (!capture.ownsStart()) {
        return { outcome: 'declined', reason: ROUTE_CHANGED };
    }
    if (!capture.ownsRoute()) {
        return { outcome: 'declined', reason: ROUTE_CHANGED };
    }
    if (capture.endpointsChanged()) {
        publishStatus(capture, 'unavailable', ROUTE_CHANGED);
        return { outcome: 'declined', reason: ROUTE_CHANGED };
    }
    const detector = readInstalledDetector(capture, result, commands);
    if (detector.outcome === 'unavailable') {
        publishStatus(capture, 'unavailable', detector.reason);
        return { outcome: 'dry' };
    }
    const { attachment } = detector;
    if (!attachment.isCurrent()) {
        publishStatus(capture, 'unavailable', ROUTE_CHANGED);
        return { outcome: 'declined', reason: ROUTE_CHANGED };
    }

    publishStatus(capture, 'waiting');
    const stoppedFence = await readStoppedDetectorFence(result, attachment.isCurrent);
    if (!ownsStartWithSource(capture)) {
        publishStatus(capture, 'unavailable', ROUTE_CHANGED);
        return { outcome: 'declined', reason: ROUTE_CHANGED };
    }
    if (!attachment.isCurrent()) {
        publishStatus(capture, 'unavailable', ROUTE_CHANGED);
        return { outcome: 'declined', reason: ROUTE_CHANGED };
    }
    if (stoppedFence === undefined) {
        publishStatus(capture, 'unavailable', 'The stopped native graph or CLAP attachment could not be verified');
        return { outcome: 'dry' };
    }
    return submitDetector({ backend, capture, attachment, stoppedFence });
}
