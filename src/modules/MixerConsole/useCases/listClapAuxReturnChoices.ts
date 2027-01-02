import { pluginScanStore } from '#/modules/PluginHost/stores';
import { findScannedPluginForDevice, listClapAuxOutputs, listVst3AuxOutputs } from '#/modules/PluginHost/useCases';
import { type ClapAuxReturn } from '#/modules/Routing/events';
import { captureClapAuxReturnProject, describeClapAuxReturnEndpointRefusal } from '#/modules/Routing/useCases';
import { parsePortablePluginId } from '#/utils/parsePortablePluginId';

import { type Device, type Track } from '../models/TrackViewTypes';

type Choice = {
    key: string;
    label: string;
    reason: string | null;
    selection: {
        route: ClapAuxReturn;
        instanceId: string;
        layoutWitness: string;
        name: string;
        isCurrentProject: () => boolean;
    } | null;
};

function isVst3Device(device: Device): boolean {
    const scannedFormat = findScannedPluginForDevice(
        device,
        pluginScanStore.value?.scannedPlugins ?? []
    )?.format;
    const format = scannedFormat ?? parsePortablePluginId(device.externalPluginPortableId)?.format;
    return format?.toLowerCase() === 'vst3';
}

export async function listClapAuxReturnChoices(tracks: readonly Track[], busId: string): Promise<Choice[]> {
    const isCurrentProject = captureClapAuxReturnProject();
    const sources = tracks
        .filter((track) => track.kind === 'audio' || track.kind === 'midi')
        .flatMap((track) =>
            track.devices.flatMap((device) => {
                const { externalInstanceId: instanceId, externalPluginId: pluginId } = device;
                return instanceId && pluginId ? [{ track, device, instanceId, pluginId }] : [];
            })
        );
    const choices = await Promise.all(
        sources.map(async ({ track, device, instanceId, pluginId }): Promise<Choice[]> => {
            const sourceLabel = `${track.name} / ${device.name}`;
            if (isVst3Device(device)) {
                const { outputs, reason } = await listVst3AuxOutputs(instanceId);
                if (reason) {
                    return [{ key: device.id, label: sourceLabel, reason, selection: null }];
                }
                return outputs.map(({ portName, layoutWitness, channelCount }) => {
                    const route: ClapAuxReturn = {
                        busId,
                        sourceTrackId: track.id,
                        deviceId: device.id,
                        pluginId,
                        direction: 'output',
                        portName,
                    };
                    return {
                        key: `${device.id}/vst3:${portName}`,
                        label: `${sourceLabel} / ${portName} (${channelCount} ${channelCount === 1 ? 'channel' : 'channels'})`,
                        reason: describeClapAuxReturnEndpointRefusal(route),
                        selection: { route, instanceId, layoutWitness, name: portName, isCurrentProject },
                    };
                });
            }
            const { outputs, reason } = await listClapAuxOutputs(instanceId);
            if (reason) {
                return [{ key: device.id, label: sourceLabel, reason, selection: null }];
            }
            return outputs.map(({ portId, name, layoutWitness, channelCount }) => {
                const route: ClapAuxReturn = {
                    busId,
                    sourceTrackId: track.id,
                    deviceId: device.id,
                    pluginId,
                    direction: 'output',
                    portId,
                };
                return {
                    key: `${device.id}/${portId}`,
                    label: `${sourceLabel} / ${name} (${channelCount} ${channelCount === 1 ? 'channel' : 'channels'})`,
                    reason: describeClapAuxReturnEndpointRefusal(route),
                    selection: { route, instanceId, layoutWitness, name, isCurrentProject },
                };
            });
        })
    );
    return choices.flat();
}
