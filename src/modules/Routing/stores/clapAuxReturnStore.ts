import { getBackend, getConflicts, getHeads, getObjectId, type Doc } from '@automerge/automerge';

import { createStore } from '#/infra/store/createStore';
import { AutomergeStorageWriteConflictError } from '#/infra/store/storage/automergeStorageErrors';
import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';
import { projectPendingFlush } from '#/infra/store/storage/projectPendingFlush';
import { type CrdtSlotPresence } from '#/infra/store/storage/reconcileCrdtSlot';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type ClapAuxReturn } from '../events/routingAppActions';

import { clapAuxReturnKey } from './clapAuxReturnKey';
import { clapAuxReturnWitnessStore } from './clapAuxReturnWitnessStore';

const DOC_PREFIX_ROOT = 'root';
type RoutesByBusId = Readonly<Partial<Record<string, ClapAuxReturn>>>;

type ClapAuxReturnState = {
    routesByBusId: RoutesByBusId;
    // A canonical table can name the row it copied unchanged from a legacy singleton.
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

/**
 * Reads one route from the document the way the store reads an inbound slot:
 * a conflicted `clapAuxReturn` slot is resolved over its alternatives first.
 */
export function readClapAuxReturnFromDocument(
    document: Readonly<Record<string, unknown>>,
    busId: string
): ClapAuxReturn | null {
    const conflicts = getConflicts(document as Doc<Readonly<Record<string, unknown>>>, 'clapAuxReturn');
    if (conflicts) {
        return readClapAuxReturn(busId, resolveSlotConflicts(Object.values(conflicts)).routesByBusId);
    }
    return readClapAuxReturn(busId, sanitize(document.clapAuxReturn).routesByBusId);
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

function readAlternativeRowId(document: Doc<Record<string, unknown>>, slotId: string, busId: string): string | null {
    // getConflicts() only materializes plain rows for alternatives outside a change.
    const backend = getBackend(document);
    const heads = getHeads(document);
    const rows = backend.getWithType(slotId, 'routesByBusId', heads);
    if (rows?.[0] !== 'map') {
        return null;
    }
    const row = backend.getWithType(rows[1], busId, heads);
    return row?.[0] === 'map' ? row[1] : null;
}

export function readClapAuxReturnRowIds(document: Doc<Record<string, unknown>>, route: ClapAuxReturn): string[] {
    const conflicts = getConflicts(document, 'clapAuxReturn');
    let entries: readonly (readonly [string | null, unknown])[] = [[null, document.clapAuxReturn]];
    if (conflicts) {
        entries = Object.entries(conflicts);
    }
    const ids: string[] = [];
    const key = clapAuxReturnKey(route);
    for (const [slotId, slot] of entries) {
        if (!isRecord(slot) || !isRecord(slot.routesByBusId) || !Object.hasOwn(slot.routesByBusId, route.busId)) {
            continue;
        }
        const row = slot.routesByBusId[route.busId];
        if (isRecord(row) && clapAuxReturnKey(readStoredRoute(row)) === key) {
            const id = slotId ? readAlternativeRowId(document, slotId, route.busId) : getObjectId(row);
            if (id) {
                ids.push(id);
            }
        }
    }
    return ids.sort();
}

function readConflictSlot(value: unknown) {
    const state = sanitize(value);
    const copiedLegacy = isRecord(value) && isRecord(value.routesByBusId) ? state.route : null;
    return { routes: state.routesByBusId, copiedLegacy };
}

function resolveSlotConflicts(values: readonly unknown[]): ClapAuxReturnState {
    const slots = values.map(readConflictSlot);
    const rows = new Map<string, ClapAuxReturn>();
    for (const { routes, copiedLegacy } of slots) {
        for (const route of Object.values(routes).filter(isClapAuxReturn)) {
            const key = clapAuxReturnKey(route);
            // A copied legacy row contributes nothing against a concurrent edit or removal of that row.
            if (
                key === clapAuxReturnKey(copiedLegacy) &&
                slots.some((slot) => clapAuxReturnKey(slot.routes[route.busId]) !== key)
            ) {
                continue;
            }
            const previous = rows.get(route.busId);
            if (!previous || key < clapAuxReturnKey(previous)) {
                rows.set(route.busId, route);
            }
        }
    }
    return { routesByBusId: Object.fromEntries(rows) };
}

function convertLegacySlot(current: ClapAuxReturnState, value: ClapAuxReturnState): ClapAuxReturnState {
    const copied = current.route;
    if (copied && valuesEqual(copied, value.routesByBusId[copied.busId])) {
        return { routesByBusId: value.routesByBusId, route: copied };
    }
    return value;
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

/**
 * The pending routes rebased over the document's authority by the flush's own
 * three-way reconcile (issue 5521): a route the peer changed and another the
 * write changed both survive, because the `routesByBusId` map is keyed by its
 * row identity.
 */
function rebasePendingClapAuxReturns(input: {
    baseValue: ClapAuxReturnState | null;
    pendingValue: ClapAuxReturnState | null;
    hydratedValue: ClapAuxReturnState;
    flushBaseUnknown: boolean;
    baseDocumentPresence: CrdtSlotPresence | undefined;
}): ClapAuxReturnState | null {
    if (input.pendingValue === null) {
        return null;
    }
    if (input.baseValue === null || input.flushBaseUnknown) {
        return input.hydratedValue;
    }
    let documentPresence: CrdtSlotPresence | undefined;
    if (input.baseDocumentPresence !== undefined) {
        documentPresence = { slot: sanitize(input.baseDocumentPresence.slot) };
    }
    return (
        projectPendingFlush({
            key: 'clapAuxReturn',
            baseValue: input.baseValue,
            pendingValue: input.hydratedValue,
            authorityValue: input.pendingValue,
            replayable: true,
            toDurable: (value) => value,
            identityByField: undefined,
            documentPresence,
        }) ?? input.hydratedValue
    );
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
                doc[key] = convertLegacySlot(current, value);
                return;
            }
            writeChangedRows(slots, maps, current.routesByBusId, value.routesByBusId);
        },
        rebasePending: rebasePendingClapAuxReturns,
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
