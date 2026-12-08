import { createStore } from '#/infra/store/createStore';
import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';
import { isRecord } from '#/utils/structuralEquality';

import { type ClapAuxReturn } from '../events/routingAppActions';

const DOC_PREFIX_ROOT = 'root';
const empty = { route: null };

function isNonEmptyId(value: unknown): boolean {
    return typeof value === 'string' && value.length > 0;
}

function isDeclaredPortId(value: unknown): boolean {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 0xffffffff;
}

const STABLE_ROUTE_FIELDS = Object.entries({
    sourceTrackId: isNonEmptyId,
    deviceId: isNonEmptyId,
    pluginId: isNonEmptyId,
    direction: (value) => value === 'output',
    portId: isDeclaredPortId,
    busId: isNonEmptyId,
} satisfies Record<keyof ClapAuxReturn, (value: unknown) => boolean>);

export function isClapAuxReturn(value: unknown): value is ClapAuxReturn {
    return (
        isRecord(value) &&
        Reflect.ownKeys(value).length === STABLE_ROUTE_FIELDS.length &&
        STABLE_ROUTE_FIELDS.every(([key, isValid]) => Object.hasOwn(value, key) && isValid(value[key]))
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
