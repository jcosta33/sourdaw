import { getConflicts, getObjectId } from '@automerge/automerge';

import { createStore } from '#/infra/store/createStore';
import { AutomergeStorageWriteConflictError } from '#/infra/store/storage/automergeStorageErrors';
import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type ClapAuxReturn } from '../events/routingAppActions';

import { clapAuxReturnKey } from './clapAuxReturnKey';
import { clapAuxReturnWitnessStore } from './clapAuxReturnWitnessStore';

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

function projectReturns(routesByBusId: RoutesByBusId): ClapAuxReturn[] {
    const selected: ClapAuxReturn[] = [];
    for (const busId of Object.keys(routesByBusId).sort()) {
        const route = routesByBusId[busId];
        if (route && !describeClapAuxReturnPairRefusal(route, selected)) {
            selected.push(route);
        }
    }
    return selected;
}

export function getClapAuxReturns(routesByBusId = clapAuxReturnStore.value?.routesByBusId): ClapAuxReturn[] {
    return projectReturns(routesByBusId ?? empty.routesByBusId);
}

export function readClapAuxReturn(
    busId: string,
    routesByBusId = clapAuxReturnStore.value?.routesByBusId
): ClapAuxReturn | null {
    return getClapAuxReturns(routesByBusId).find((route) => route.busId === busId) ?? null;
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
    return first && second ? [first, second] : first;
}

function readStoredRoute(value: unknown): ClapAuxReturn | null {
    if (!isRecord(value)) {
        return null;
    }
    // Materialized Automerge maps have own internal symbols that are not persisted route fields.
    const route = typeof getObjectId(value) === 'string' ? Object.fromEntries(Object.entries(value)) : value;
    return isClapAuxReturn(route) ? route : null;
}

function sanitize(value: unknown): ClapAuxReturnState {
    if (!isRecord(value)) {
        return empty;
    }
    const route = readStoredRoute(value.route);
    if (isRecord(value.routesByBusId)) {
        const rows = new Map<string, ClapAuxReturn>();
        for (const [id, stored] of Object.entries(value.routesByBusId)) {
            const decoded = readStoredRoute(stored);
            if (decoded?.busId === id) {
                rows.set(id, decoded);
            }
        }
        const routesByBusId = Object.fromEntries(rows);
        if (value.route === null || route) {
            return { routesByBusId, route };
        }
        return { routesByBusId };
    }
    if (route) {
        return { route, routesByBusId: { [route.busId]: route } };
    }
    return value.route === null ? { ...empty, route: null } : empty;
}

function resolveSlotConflicts(values: readonly unknown[]): ClapAuxReturnState {
    const rows = new Map<string, ClapAuxReturn>();
    for (const value of values) {
        for (const route of Object.values(sanitize(value).routesByBusId).filter(isClapAuxReturn)) {
            const previous = rows.get(route.busId);
            if (!previous || clapAuxReturnKey(route) < clapAuxReturnKey(previous)) {
                rows.set(route.busId, route);
            }
        }
    }
    return { routesByBusId: Object.fromEntries(rows) };
}

function writeReturnRow(maps: Record<string, unknown>[], busId: string, route: ClapAuxReturn | undefined): void {
    const target = maps.find((map) => Object.hasOwn(map, busId)) ?? maps[0];
    for (const map of maps) {
        if ((map !== target || !route) && Object.hasOwn(map, busId)) {
            delete map[busId];
        }
    }
    if (route && target) {
        target[busId] = route;
    }
}

export const clapAuxReturnStore = createStore<ClapAuxReturnState>({
    storage: createAutomergeStorage(DOC_PREFIX_ROOT, 'clapAuxReturn', {
        hydrateMissing: () => empty,
        fromCrdt: sanitize,
        resolveCrdtConflicts: resolveSlotConflicts,
        mutateCrdt: ({ doc, key, baseValue, value }) => {
            const raw = doc[key];
            const conflicts = getConflicts(doc, key);
            const alternatives: readonly unknown[] = conflicts ? Object.values(conflicts) : [raw];
            const current = conflicts ? resolveSlotConflicts(alternatives) : sanitize(raw);
            if (!valuesEqual(current.routesByBusId, baseValue?.routesByBusId ?? empty.routesByBusId)) {
                throw new AutomergeStorageWriteConflictError('CLAP auxiliary returns changed before the write');
            }
            const slots = alternatives.filter(isRecord);
            const maps = slots.map((slot) => slot.routesByBusId).filter(isRecord);
            if (maps.length === 0) {
                // A first edit of an absent or legacy slot must expose each concurrent new map at the outer slot.
                doc[key] = value;
                return;
            }
            writeChangedRows(slots, maps, current.routesByBusId, value.routesByBusId);
        },
    }),
    initialData: empty,
    sanitize,
});

function writeChangedRows(
    slots: Record<string, unknown>[],
    maps: Record<string, unknown>[],
    before: RoutesByBusId,
    after: RoutesByBusId
): void {
    const changed = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const busId of changed) {
        const previous = Object.hasOwn(before, busId) ? before[busId] : undefined;
        const next = Object.hasOwn(after, busId) ? after[busId] : undefined;
        if (!valuesEqual(previous, next)) {
            writeReturnRow(maps, busId, next);
            for (const slot of slots) {
                if (isClapAuxReturn(slot.route) && slot.route.busId === busId) {
                    delete slot.route;
                }
            }
        }
    }
}

clapAuxReturnStore.subscribe((state) => {
    const witnesses = clapAuxReturnWitnessStore.value;
    if (!state || !witnesses?.size) {
        return;
    }
    const selected = new Set(getClapAuxReturns(state.routesByBusId).map((route) => route.busId));
    const suppressed = Object.values(state.routesByBusId).filter(
        (route): route is ClapAuxReturn => isClapAuxReturn(route) && !selected.has(route.busId)
    );
    if (suppressed.some((route) => witnesses.has(clapAuxReturnKey(route)))) {
        const remaining = new Map(witnesses);
        for (const route of suppressed) {
            remaining.delete(clapAuxReturnKey(route));
        }
        clapAuxReturnWitnessStore.set(remaining);
    }
});
