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

export function captureSavedClapDetectorStart() {
    const ownsRequest = invalidateSavedClapDetectorStart();
    const saved = sidechainStore.value?.clapDetectorRoute;
    if (!saved) {
        return null;
    }
    const { id, sourceTrackId, targetTrackId, targetDeviceId, clapDetector } = saved;
    const { pluginId, descriptorId, sourceChannel, portId } = clapDetector;
    const route = {
        id,
        sourceTrackId,
        targetTrackId,
        targetDeviceId,
        clapDetector: { pluginId, descriptorId, sourceChannel, portId },
    };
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
    let releaseAttachment: () => void = () => undefined;
    if (targetInstanceId !== undefined) {
        releaseAttachment = externalPluginParameterStore.subscribe(() => observeAttachment());
    }
    const releaseEndpoints = trackStore.subscribe(() => observeEndpoints());
    let changed = false;
    const releaseRoute = sidechainStore.subscribe((value) => {
        if (!valuesEqual(route, value?.clapDetectorRoute)) {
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
        ownsRoute: () => ownsStart() && !changed && valuesEqual(route, sidechainStore.value?.clapDetectorRoute),
        endpointsChanged: () =>
            endpointsLost || (attachmentPredicate !== null && (attachmentLost || !attachmentPredicate())),
        release: () => {
            releaseRoute();
            releaseAttachment();
            releaseEndpoints();
        },
    };
}
