import { createStore } from '#/infra/store/createStore';
import { trackStore } from '#/modules/Arrangement/stores';

import { type ClapAuxReturn } from '../events/routingAppActions';

import { clapAuxReturnKey } from './clapAuxReturnKey';

type Witness = Readonly<{ instanceId: string; layoutWitness: string; name: string }>;

export const clapAuxReturnProjectLifetime = { generation: 0 };

export const clapAuxReturnWitnessStore = createStore<ReadonlyMap<string, Witness>>({ initialData: new Map() });

export function readClapAuxReturnInstance(route: ClapAuxReturn): string | undefined {
    const source = trackStore.value?.tracks.find((track) => track.id === route.sourceTrackId);
    return source?.devices.find((device) => device.id === route.deviceId && device.externalPluginId === route.pluginId)
        ?.externalInstanceId;
}

export function readClapAuxReturnWitness(
    route: ClapAuxReturn,
    witnesses = clapAuxReturnWitnessStore.value
): Witness | undefined {
    const witness = witnesses?.get(clapAuxReturnKey(route));
    return witness?.instanceId === readClapAuxReturnInstance(route) ? witness : undefined;
}
