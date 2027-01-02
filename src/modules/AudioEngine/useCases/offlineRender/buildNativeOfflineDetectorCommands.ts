import { type Track } from '#/modules/Arrangement/stores';

import { type AudioGraphSavedDetectorCommand } from '../../models/AudioGraphBackend';

import { resolveSavedOfflineDetectorRoute, type SavedOfflineDetectorRoute } from './resolveSavedOfflineDetectorRoute';

/**
 * Emits the native `connect-clap-detector` or `connect-vst3-detector` command
 * for a saved hosted detector route whose target track contributes audio and
 * whose target device holds a loaded external instance id.
 */
export function buildNativeOfflineDetectorCommands({
    savedDetectorRoute,
    renderableTracks,
    contributingTrackIds,
    engineIncarnation,
}: {
    savedDetectorRoute: SavedOfflineDetectorRoute | null | undefined;
    renderableTracks: readonly Track[];
    contributingTrackIds: ReadonlySet<string>;
    engineIncarnation: string;
}): AudioGraphSavedDetectorCommand[] {
    const resolved = resolveSavedOfflineDetectorRoute({ savedDetectorRoute, tracks: renderableTracks });
    if (!resolved || !contributingTrackIds.has(resolved.targetTrack.id)) {
        return [];
    }
    const instanceId = resolved.targetDevice.externalInstanceId;
    if (typeof instanceId !== 'string' || instanceId.length === 0) {
        return [];
    }
    if ('vst3Detector' in resolved.route) {
        return [
            {
                kind: 'connect-vst3-detector',
                sourceStripId: resolved.route.sourceTrackId,
                sourceChannel: resolved.route.vst3Detector.sourceChannel,
                target: {
                    deviceId: resolved.route.targetDeviceId,
                    instanceId,
                    engineIncarnation,
                    projectEndpoint: {
                        trackId: resolved.route.targetTrackId,
                        descriptorId: resolved.route.vst3Detector.descriptorId,
                        portName: resolved.route.vst3Detector.portName,
                        stoppedFence: 0,
                    },
                },
            },
        ];
    }
    return [
        {
            kind: 'connect-clap-detector',
            sourceStripId: resolved.route.sourceTrackId,
            sourceChannel: resolved.route.clapDetector.sourceChannel,
            target: {
                deviceId: resolved.route.targetDeviceId,
                instanceId,
                engineIncarnation,
                portId: resolved.route.clapDetector.portId,
                projectEndpoint: {
                    trackId: resolved.route.targetTrackId,
                    descriptorId: resolved.route.clapDetector.descriptorId,
                    stoppedFence: 0,
                },
            },
        },
    ];
}
