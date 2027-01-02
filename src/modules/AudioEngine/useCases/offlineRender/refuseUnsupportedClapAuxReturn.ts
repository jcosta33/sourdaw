import { getClapAuxReturns } from '#/modules/Routing/stores';

import { createExportError } from '../../errors/ExportError';
import { isEngineHostedPluginDeviceType } from '../../repositories/deviceStrategy/isEngineHostedPluginDeviceType';

import { type OfflineRenderProjectSource } from './OfflineRenderSource';

export function refuseUnsupportedClapAuxReturn(
    trackState: OfflineRenderProjectSource['tracks'],
    project?: Pick<OfflineRenderProjectSource, 'clapAuxReturn'>
): void {
    if (!trackState) {
        return;
    }
    const saved = project?.clapAuxReturn;
    if (project && !saved) {
        return;
    }
    const selection = saved ?? getClapAuxReturns();
    const routes = 'busId' in selection ? [selection] : selection;
    const { tracks } = trackState;
    for (const route of routes) {
        const bus = tracks.find((track) => track.id === route.busId && track.kind === 'bus' && !track.disabled);
        const source = tracks.find(
            (track) =>
                track.id === route.sourceTrackId && (track.kind === 'audio' || track.kind === 'midi') && !track.disabled
        );
        // A removed endpoint leaves the intent dormant for Undo. The stable keys
        // also identify the device in a capture made without a live instance.
        if (
            bus &&
            source?.devices.some(
                (device) =>
                    device.id === route.deviceId &&
                    device.externalPluginId === route.pluginId &&
                    isEngineHostedPluginDeviceType(device.type)
            )
        ) {
            throw createExportError(
                `Audio export cannot include the ${'portName' in route ? 'VST3' : 'CLAP'} auxiliary return on ${bus.name}. Disconnect it in that Bus input before exporting.`
            );
        }
    }
}
