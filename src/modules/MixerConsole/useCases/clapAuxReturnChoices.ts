import { executeUserAppAction } from '#/modules/Command/useCases';
import { listClapAuxOutputs } from '#/modules/PluginHost/useCases';
import { type ClapAuxReturn } from '#/modules/Routing/events';
import { readClapAuxReturnInstance } from '#/modules/Routing/stores';
import {
    captureClapAuxReturnProject,
    describeClapAuxReturnEndpointRefusal,
    getClapAuxReturn,
    rememberClapAuxReturnWitness,
} from '#/modules/Routing/useCases';
import { isTransportIdle } from '#/modules/Transport/useCases';

import { type Track } from '../models/TrackViewTypes';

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

export const stoppedClapAuxReturnReason = 'Stop playback to change the Bus input.';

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
            const sourceLabel = track.name + ' / ' + device.name;
            const { outputs, reason } = await listClapAuxOutputs(instanceId);
            if (reason) {
                return [{ key: device.id, label: sourceLabel, reason, selection: null }];
            }
            return outputs.map(({ portId, name, layoutWitness }) => {
                const route: ClapAuxReturn = {
                    busId,
                    sourceTrackId: track.id,
                    deviceId: device.id,
                    pluginId,
                    direction: 'output',
                    portId,
                };
                return {
                    key: device.id + '/' + portId,
                    label: sourceLabel + ' / ' + name,
                    reason: describeClapAuxReturnEndpointRefusal(route),
                    selection: { route, instanceId, layoutWitness, name, isCurrentProject },
                };
            });
        })
    );
    return choices.flat();
}

export async function commitClapAuxReturnChoice(choice: Choice | null, busId: string): Promise<string | null> {
    if (!isTransportIdle()) {
        return stoppedClapAuxReturnReason;
    }
    const expectedRoute = getClapAuxReturn();
    if (!choice) {
        if (expectedRoute?.busId === busId) {
            await executeUserAppAction({ type: 'setClapAuxReturn', payload: { route: null, expectedRoute } });
        }
        return null;
    }
    const selection = choice.selection;
    if (!selection || choice.reason) {
        return choice.reason ?? 'The selected CLAP output is unavailable.';
    }
    const { route, instanceId, layoutWitness, name, isCurrentProject } = selection;
    const { outputs, reason } = await listClapAuxOutputs(instanceId);
    if (!isTransportIdle()) {
        return stoppedClapAuxReturnReason;
    }
    if (
        !isCurrentProject() ||
        readClapAuxReturnInstance(route) !== instanceId ||
        !outputs.some((output) => output.portId === route.portId && output.layoutWitness === layoutWitness)
    ) {
        return reason ?? 'The selected CLAP output changed. Open the Bus input and select it again.';
    }
    const invalid = describeClapAuxReturnEndpointRefusal(route);
    if (invalid) {
        return invalid;
    }
    rememberClapAuxReturnWitness(route, { instanceId, layoutWitness, name });
    await executeUserAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute } });
    return null;
}
