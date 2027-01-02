import { trackStore } from '#/modules/Arrangement/stores';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { externalPluginParameterStore } from '#/modules/PluginHost/stores';
import { captureExternalPluginAttachment } from '#/modules/PluginHost/useCases';
import { sidechainStore } from '#/modules/Routing/stores';
import { valuesEqual } from '#/utils/structuralEquality';

import { nativeClapDetectorStatusStore } from '../../stores/nativeClapDetectorStatusStore';

import { invalidateSavedClapDetectorStart } from './invalidateSavedClapDetectorStart';

function readTargetInstanceId(targetTrackId: string, targetDeviceId: string, pluginId: string): string | undefined {
    const device = trackStore.value?.tracks
        .find((track) => track.id === targetTrackId)
        ?.devices.find((candidate) => candidate.id === targetDeviceId);
    if (device === undefined || device.type !== 'external-plugin' || device.externalPluginId !== pluginId) {
        return undefined;
    }
    return device.externalInstanceId;
}

type SavedDetectorRoute =
    | NonNullable<NonNullable<typeof sidechainStore.value>['clapDetectorRoute']>
    | NonNullable<NonNullable<typeof sidechainStore.value>['vst3DetectorRoute']>;

function copySavedDetectorRoute(saved: SavedDetectorRoute): SavedDetectorRoute {
    if ('vst3Detector' in saved) {
        return {
            id: saved.id,
            sourceTrackId: saved.sourceTrackId,
            targetTrackId: saved.targetTrackId,
            targetDeviceId: saved.targetDeviceId,
            vst3Detector: {
                pluginId: saved.vst3Detector.pluginId,
                descriptorId: saved.vst3Detector.descriptorId,
                sourceChannel: saved.vst3Detector.sourceChannel,
                portName: saved.vst3Detector.portName,
            },
        };
    }
    return {
        id: saved.id,
        sourceTrackId: saved.sourceTrackId,
        targetTrackId: saved.targetTrackId,
        targetDeviceId: saved.targetDeviceId,
        clapDetector: {
            pluginId: saved.clapDetector.pluginId,
            descriptorId: saved.clapDetector.descriptorId,
            sourceChannel: saved.clapDetector.sourceChannel,
            portId: saved.clapDetector.portId,
        },
    };
}

export function captureSavedClapDetectorStart() {
    const ownsRequest = invalidateSavedClapDetectorStart();
    const clapSaved = sidechainStore.value?.clapDetectorRoute;
    const vst3Saved = sidechainStore.value?.vst3DetectorRoute;
    const saved = clapSaved ?? vst3Saved;
    if (!saved) {
        return null;
    }
    const route = copySavedDetectorRoute(saved);
    const { sourceTrackId, targetTrackId, targetDeviceId } = route;
    const pluginId = 'vst3Detector' in route ? route.vst3Detector.pluginId : route.clapDetector.pluginId;
    function readCurrentRoute(value: typeof sidechainStore.value) {
        return 'vst3Detector' in route ? value?.vst3DetectorRoute : value?.clapDetectorRoute;
    }
    const root = captureProjectRootIdentity();
    const sourcePresentAtStart = trackStore.value?.tracks.some((track) => track.id === sourceTrackId) === true;
    const targetInstanceId = readTargetInstanceId(targetTrackId, targetDeviceId, pluginId);
    const targetPresentAtStart = targetInstanceId !== undefined;
    let attachmentPredicate: (() => boolean) | null = null;
    let attachmentLost = false;
    let endpointsLost = false;

    function observeAttachment(): void {
        if (targetInstanceId === undefined) {
            return;
        }
        const predicate = attachmentPredicate;
        if (predicate === null) {
            const captured = captureExternalPluginAttachment(targetInstanceId);
            if (captured !== null) {
                attachmentPredicate = captured;
            }
            return;
        }
        if (!predicate()) {
            attachmentLost = true;
        }
    }

    function observeEndpoints(): void {
        if (sourcePresentAtStart && trackStore.value?.tracks.some((track) => track.id === sourceTrackId) !== true) {
            endpointsLost = true;
        }
        if (
            targetPresentAtStart &&
            readTargetInstanceId(targetTrackId, targetDeviceId, pluginId) !== targetInstanceId
        ) {
            endpointsLost = true;
        }
    }

    observeAttachment();
    let releaseAttachment: (() => void) | undefined;
    if (targetInstanceId !== undefined) {
        releaseAttachment = externalPluginParameterStore.subscribe(() => observeAttachment());
    }
    const releaseEndpoints = trackStore.subscribe(() => observeEndpoints());
    let changed = false;
    const releaseRoute = sidechainStore.subscribe((value) => {
        if (!valuesEqual(route, readCurrentRoute(value))) {
            changed = true;
            if (ownsStart()) {
                nativeClapDetectorStatusStore.set(null);
            }
        }
    });

    function ownsStart(): boolean {
        return ownsRequest() && captureProjectRootIdentity() === root;
    }
    return {
        route,
        ownsStart,
        ownsRoute: () => ownsStart() && !changed && valuesEqual(route, readCurrentRoute(sidechainStore.value)),
        endpointsChanged: () =>
            endpointsLost || (attachmentPredicate !== null && (attachmentLost || !attachmentPredicate())),
        release: () => {
            releaseRoute();
            releaseAttachment?.();
            releaseEndpoints();
        },
    };
}
