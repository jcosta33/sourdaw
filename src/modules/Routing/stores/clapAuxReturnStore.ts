import { createStore } from '#/infra/store/createStore';
import { AutomergeStorageWriteConflictError } from '#/infra/store/storage/automergeStorageErrors';
import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type ClapAuxReturn } from '../events/routingAppActions';

const DOC_PREFIX_ROOT = 'root';
type RoutesByBusId = Readonly<Partial<Record<string, ClapAuxReturn>>>;

type ClapAuxReturnState = {
    routesByBusId: RoutesByBusId;
    // Retained in the hydrated base until the next edit removes the old CRDT field.
    route?: ClapAuxReturn | null;
};

type PersistedClapAuxReturn = ClapAuxReturn | readonly [ClapAuxReturn, ClapAuxReturn];

const empty: ClapAuxReturnState = { routesByBusId: {} };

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

function sameInstrument(left: ClapAuxReturn, right: ClapAuxReturn): boolean {
    return (
        left.sourceTrackId === right.sourceTrackId &&
        left.deviceId === right.deviceId &&
        left.pluginId === right.pluginId
    );
}

function isClapAuxReturnPair(first: ClapAuxReturn, second: ClapAuxReturn): boolean {
    return first.busId !== second.busId && first.portId !== second.portId && sameInstrument(first, second);
}

export function isPersistedClapAuxReturn(value: unknown): value is PersistedClapAuxReturn {
    if (!Array.isArray(value)) {
        return isClapAuxReturn(value);
    }
    const routes: readonly unknown[] = value;
    if (routes.length !== 2) {
        return false;
    }
    const [first, second] = routes;
    return isClapAuxReturn(first) && isClapAuxReturn(second) && isClapAuxReturnPair(first, second);
}

export function getClapAuxReturns(routesByBusId = clapAuxReturnStore.value?.routesByBusId): ClapAuxReturn[] {
    return Object.values(routesByBusId ?? {}).filter(isClapAuxReturn);
}

export function readClapAuxReturn(
    busId: string,
    routesByBusId = clapAuxReturnStore.value?.routesByBusId
): ClapAuxReturn | null {
    return routesByBusId && Object.hasOwn(routesByBusId, busId) ? (routesByBusId[busId] ?? null) : null;
}

export function describeClapAuxReturnPairRefusal(route: ClapAuxReturn, routes = getClapAuxReturns()): string | null {
    const siblings = routes.filter((other) => other.busId !== route.busId);
    if (siblings.length >= 2) {
        return 'Only two auxiliary returns can be selected.';
    }
    if (siblings.some((other) => !sameInstrument(other, route))) {
        return 'Select two auxiliary returns on the same CLAP instrument.';
    }
    if (siblings.some((other) => other.portId === route.portId)) {
        return 'This CLAP output is already assigned to another Bus.';
    }
    return null;
}

export function readPersistedClapAuxReturn(): PersistedClapAuxReturn | undefined {
    const routes = getClapAuxReturns();
    const [first, second] = routes;
    if (routes.length > 2 || (first && second && !isClapAuxReturnPair(first, second))) {
        throw new Error('The saved CLAP auxiliary returns must use distinct outputs on the same instrument.');
    }
    return first && second ? [first, second] : first;
}

function sanitize(value: unknown): ClapAuxReturnState {
    if (!isRecord(value)) {
        return empty;
    }
    if (isRecord(value.routesByBusId)) {
        const rows = Object.entries(value.routesByBusId).filter((entry): entry is [string, ClapAuxReturn] => {
            const [id, route] = entry;
            return isClapAuxReturn(route) && route.busId === id;
        });
        const routesByBusId = Object.fromEntries(rows);
        const route = value.route;
        if (route === null || isClapAuxReturn(route)) {
            return { routesByBusId, route };
        }
        return { routesByBusId };
    }
    const route = value.route;
    if (isClapAuxReturn(route)) {
        return { route, routesByBusId: { [route.busId]: route } };
    }
    return route === null ? { ...empty, route } : empty;
}

export const clapAuxReturnStore = createStore<ClapAuxReturnState>({
    storage: createAutomergeStorage(DOC_PREFIX_ROOT, 'clapAuxReturn', {
        hydrateMissing: () => empty,
        fromCrdt: sanitize,
        mutateCrdt: ({ doc, key, baseValue, value }) => {
            const current = sanitize(doc[key]);
            if (!valuesEqual(current.routesByBusId, baseValue?.routesByBusId ?? empty.routesByBusId)) {
                throw new AutomergeStorageWriteConflictError('CLAP auxiliary returns changed before the write');
            }
            // Independent row updates can merge into a selection that neither peer could make.
            doc[key] = value;
        },
    }),
    initialData: empty,
    sanitize,
});
