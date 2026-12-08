import { createStore } from '#/infra/store/createStore';
import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';

import { type ClapAuxReturn } from '../events/routingAppActions';

const DOC_PREFIX_ROOT = 'root';
const empty = { route: null };

export function isClapAuxReturn(value: unknown): value is ClapAuxReturn {
    return (
        typeof value === 'object' &&
        value !== null &&
        'sourceTrackId' in value &&
        typeof value.sourceTrackId === 'string' &&
        value.sourceTrackId.length > 0 &&
        'deviceId' in value &&
        typeof value.deviceId === 'string' &&
        value.deviceId.length > 0 &&
        'pluginId' in value &&
        typeof value.pluginId === 'string' &&
        value.pluginId.length > 0 &&
        'direction' in value &&
        value.direction === 'output' &&
        'portId' in value &&
        typeof value.portId === 'number' &&
        Number.isInteger(value.portId) &&
        value.portId >= 0 &&
        value.portId < 0xffffffff &&
        'busId' in value &&
        typeof value.busId === 'string' &&
        value.busId.length > 0
    );
}

function sanitize(value: unknown): { route: ClapAuxReturn | null } {
    if (typeof value !== 'object' || value === null || !('route' in value) || !isClapAuxReturn(value.route)) {
        return empty;
    }
    const { sourceTrackId, deviceId, pluginId, direction, portId, busId } = value.route;
    return { route: { sourceTrackId, deviceId, pluginId, direction, portId, busId } };
}

export const clapAuxReturnStore = createStore<{ route: ClapAuxReturn | null }>({
    storage: createAutomergeStorage(DOC_PREFIX_ROOT, 'clapAuxReturn', { hydrateMissing: () => empty }),
    initialData: empty,
    sanitize,
});
