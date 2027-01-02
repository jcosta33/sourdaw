import { type Device, type Track } from '#/modules/Arrangement/stores';
import { type sidechainStore } from '#/modules/Routing/stores';

export type SavedOfflineDetectorRoute =
    | NonNullable<NonNullable<typeof sidechainStore.value>['clapDetectorRoute']>
    | NonNullable<NonNullable<typeof sidechainStore.value>['vst3DetectorRoute']>;

export type ResolvedSavedOfflineDetectorRoute = Readonly<{
    route: SavedOfflineDetectorRoute;
    format: 'CLAP' | 'VST3';
    pluginId: string;
    sourceTrack: Track;
    targetTrack: Track;
    targetDevice: Device;
}>;

/**
 * Resolves a persisted hosted detector route against the tracks a render
 * actually builds, returning null when either endpoint or the target plugin
 * device is absent, bypassed, or mismatched.
 */
export function resolveSavedOfflineDetectorRoute({
    savedDetectorRoute,
    tracks,
}: {
    savedDetectorRoute: SavedOfflineDetectorRoute | null | undefined;
    tracks: readonly Track[];
}): ResolvedSavedOfflineDetectorRoute | null {
    if (!savedDetectorRoute) {
        return null;
    }
    const sourceTrack = tracks.find((track) => track.id === savedDetectorRoute.sourceTrackId);
    const targetTrack = tracks.find((track) => track.id === savedDetectorRoute.targetTrackId);
    if (!sourceTrack || !targetTrack) {
        return null;
    }
    const targetDevice = targetTrack.devices.find((device) => device.id === savedDetectorRoute.targetDeviceId);
    const format: 'CLAP' | 'VST3' = 'vst3Detector' in savedDetectorRoute ? 'VST3' : 'CLAP';
    let pluginId: string;
    if ('vst3Detector' in savedDetectorRoute) {
        pluginId = savedDetectorRoute.vst3Detector.pluginId;
    } else {
        pluginId = savedDetectorRoute.clapDetector.pluginId;
    }
    if (
        !targetDevice ||
        targetDevice.bypassed ||
        targetDevice.type !== 'external-plugin' ||
        targetDevice.externalPluginId !== pluginId
    ) {
        return null;
    }
    return {
        route: savedDetectorRoute,
        format,
        pluginId,
        sourceTrack,
        targetTrack,
        targetDevice,
    };
}
