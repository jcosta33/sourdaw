import { clapAuxReturnStore } from '#/modules/Routing/stores';

import { createExportError } from '../../errors/ExportError';
import { isEngineHostedPluginDeviceType } from '../../repositories/deviceStrategy/isEngineHostedPluginDeviceType';

import { type OfflineRenderProjectSource } from './OfflineRenderSource';

export function refuseUnsupportedClapAuxReturn(
    trackState: OfflineRenderProjectSource['tracks'],
    project?: Pick<OfflineRenderProjectSource, 'clapAuxReturn'>
): void {
    const route = project ? project.clapAuxReturn : clapAuxReturnStore.value?.route;
    if (!route || !trackState) {
        return;
    }

    const { tracks } = trackState;
    const bus = tracks.find((track) => track.id === route.busId && track.kind === 'bus' && !track.disabled);
    const source = tracks.find(
        (track) =>
            track.id === route.sourceTrackId && (track.kind === 'audio' || track.kind === 'midi') && !track.disabled
    );
    // A removed endpoint leaves the intent dormant for Undo. The stable device
    // and plug-in keys are enough here, including in a captured project with no live instance.
    if (
        !bus ||
        !source?.devices.some(
            (device) =>
                device.id === route.deviceId &&
                device.externalPluginId === route.pluginId &&
                isEngineHostedPluginDeviceType(device.type)
        )
    ) {
        return;
    }
    throw createExportError(
        `Audio export cannot include the CLAP auxiliary return on ${bus.name}. Disconnect it in that Bus input before exporting.`
    );
}
