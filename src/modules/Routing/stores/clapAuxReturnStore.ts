import { getBackend, getConflicts, getHeads, getObjectId, type Doc } from '@automerge/automerge';

import { createStore } from '#/infra/store/createStore';
import { AutomergeStorageWriteConflictError } from '#/infra/store/storage/automergeStorageErrors';
import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';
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

type ClapReturnRoute = Extract<ClapAuxReturn, { portId: number }>;
type Vst3ReturnRoute = Extract<ClapAuxReturn, { portName: string }>;

const STABLE_CLAP_ROUTE_FIELDS = Object.entries({
    sourceTrackId: isNonEmptyId,
    deviceId: isNonEmptyId,
    pluginId: isNonEmptyId,
    direction: (value) => value === 'output',
    portId: isDeclaredPortId,
    busId: isNonEmptyId,
} satisfies Record<keyof ClapReturnRoute, (value: unknown) => boolean>);

const STABLE_VST3_ROUTE_FIELDS = Object.entries({
    sourceTrackId: isNonEmptyId,
    deviceId: isNonEmptyId,
    pluginId: isNonEmptyId,
    direction: (value) => value === 'output',
    portName: isNonEmptyId,
    busId: isNonEmptyId,
} satisfies Record<keyof Vst3ReturnRoute, (value: unknown) => boolean>);

function matchesRouteFields(
    value: Record<string, unknown>,
    fields: readonly (readonly [string, (value: unknown) => boolean])[]
): boolean {
    return (
        Reflect.ownKeys(value).length === fields.length &&
        fields.every(([key, isValid]) => Object.hasOwn(value, key) && isValid(value[key]))
    );
}

export function isClapAuxReturn(value: unknown): value is ClapAuxReturn {
    return (
        isRecord(value) &&
        (matchesRouteFields(value, STABLE_CLAP_ROUTE_FIELDS) || matchesRouteFields(value, STABLE_VST3_ROUTE_FIELDS))
    );
}

function sameInstrument(left: ClapAuxReturn, right: ClapAuxReturn): boolean {
    return (
        'portName' in left === 'portName' in right &&
        left.sourceTrackId === right.sourceTrackId &&
        left.deviceId === right.deviceId &&
        left.pluginId === right.pluginId
    );
}

function samePort(left: ClapAuxReturn, right: ClapAuxReturn): boolean {
    if ('portName' in left && 'portName' in right) {
        return left.portName === right.portName;
    }
    if (!('portName' in left) && !('portName' in right)) {
        return left.portId === right.portId;
    }
    return false;
}

function isClapAuxReturnPair(first: ClapAuxReturn, second: ClapAuxReturn): boolean {
    return first.busId !== second.busId && !samePort(first, second) && sameInstrument(first, second);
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
    const format = 'portName' in route ? 'VST3' : 'CLAP';
    if (siblings.length >= 2) {
        return 'Only two auxiliary returns can be selected.';
    }
    if (siblings.some((other) => !sameInstrument(other, route))) {
        return `Select two auxiliary returns on the same ${format} instrument.`;
    }
    if (siblings.some((other) => samePort(other, route))) {
        return `This ${format} output is already assigned to another Bus.`;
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

type RouteDocument = Doc<Record<string, unknown>>;
type RouteBackend = ReturnType<typeof getBackend>;
type RouteHeads = ReturnType<typeof getHeads>;
type StoredValue = ReturnType<RouteBackend['getAll']>[number];
type RouteStorage = { backend: RouteBackend; heads: RouteHeads };

function legacyRowMatchesBus(storage: RouteStorage, row: StoredValue, busId: string): boolean {
    if (row[0] !== 'map') {
        return false;
    }
    const { backend, heads } = storage;
    const bus = backend.getWithType(row[1], 'busId', heads);
    if (bus?.[0] === 'str') {
        return bus[1] === busId;
    }
    return bus?.[0] === 'text' && backend.text(bus[1], heads) === busId;
}

function readOwnedRoute(
    storage: RouteStorage,
    owner: StoredValue,
    raw: unknown,
    expected: ClapAuxReturn
): string | null {
    if (owner[0] !== 'map' || clapAuxReturnKey(readStoredRoute(raw)) !== clapAuxReturnKey(expected)) {
        return null;
    }
    const id = owner[1];
    const { backend, heads } = storage;
    const fields = 'portName' in expected ? STABLE_VST3_ROUTE_FIELDS : STABLE_CLAP_ROUTE_FIELDS;
    return fields.every(([field]) => backend.getAll(id, field, heads).length === 1) ? id : null;
}

function readSlotBusOwners(
    storage: RouteStorage,
    slot: Record<string, unknown>,
    slotId: string,
    expected: ClapAuxReturn
): string[] | null {
    const { backend, heads } = storage;
    const maps = backend.getAll(slotId, 'routesByBusId', heads);
    const keyed = maps.flatMap(([kind, map]) => (kind === 'map' ? backend.getAll(map, expected.busId, heads) : []));
    const legacy = backend.getAll(slotId, 'route', heads);
    const matchingLegacy = legacy.filter((row) => legacyRowMatchesBus(storage, row, expected.busId));
    // Removing a key would erase its losing alternatives as well.
    if (
        (keyed.length > 0 && maps.length !== 1) ||
        keyed.length > 1 ||
        (matchingLegacy.length > 0 && legacy.length !== 1)
    ) {
        return null;
    }
    const rows = isRecord(slot.routesByBusId) ? slot.routesByBusId : undefined;
    const candidates = [
        { raw: rows?.[expected.busId], owner: keyed[0] },
        { raw: slot.route, owner: matchingLegacy[0] },
    ];
    const owners: string[] = [];
    for (const { raw, owner } of candidates) {
        if (!owner) {
            continue;
        }
        const id = readOwnedRoute(storage, owner, raw, expected);
        if (!id) {
            return null;
        }
        owners.push(id);
    }
    return owners;
}

export function readClapAuxReturnBusOwnership(document: RouteDocument, expected: ClapAuxReturn): string[] | null {
    const conflicts = getConflicts(document, 'clapAuxReturn');
    if (conflicts && !Object.values(conflicts).some((slot) => isRecord(slot) && isRecord(slot.routesByBusId))) {
        return null;
    }
    const slots = conflicts ? Object.entries(conflicts) : [[null, document.clapAuxReturn] as const];
    const storage = { backend: getBackend(document), heads: getHeads(document) };
    const owners: string[] = [];
    for (const [slotId, slot] of slots) {
        if (!isRecord(slot)) {
            continue;
        }
        const id = slotId ?? getObjectId(slot);
        const found = id && readSlotBusOwners(storage, slot, id, expected);
        if (!found) {
            return null;
        }
        owners.push(...found);
    }
    return owners.length > 0 ? owners.sort() : null;
}

export function readCommittedClapAuxReturnRoutes(document: Doc<Record<string, unknown>>): RoutesByBusId {
    const conflicts = getConflicts(document, 'clapAuxReturn');
    return (conflicts ? resolveSlotConflicts(Object.values(conflicts)) : sanitize(document.clapAuxReturn))
        .routesByBusId;
}

export function hasClapAuxReturnDraftRow(document: Readonly<Record<string, unknown>>, busId: string): boolean {
    const slot = document.clapAuxReturn;
    return (
        isRecord(slot) &&
        ((isRecord(slot.routesByBusId) && Object.hasOwn(slot.routesByBusId, busId)) ||
            readStoredRoute(slot.route)?.busId === busId)
    );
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

function readOwnRoute(routes: RoutesByBusId, busId: string): ClapAuxReturn | undefined {
    return Object.hasOwn(routes, busId) ? routes[busId] : undefined;
}

function resolveRebasedRoute(input: {
    busId: string;
    baseRoute: ClapAuxReturn | undefined;
    hydratedRoute: ClapAuxReturn | undefined;
    pendingRoute: ClapAuxReturn | undefined;
    presenceRoutes: RoutesByBusId | undefined;
}): ClapAuxReturn | undefined {
    const { busId, baseRoute, hydratedRoute, pendingRoute, presenceRoutes } = input;
    if (valuesEqual(baseRoute, hydratedRoute)) {
        return pendingRoute;
    }
    if (hydratedRoute !== undefined) {
        return hydratedRoute;
    }
    if (presenceRoutes !== undefined && !Object.hasOwn(presenceRoutes, busId)) {
        // Stranded seed: base came only from the local cache, never from the document snapshot.
        return pendingRoute;
    }
    return undefined;
}

/**
 * The pending routes rebased atomically per `busId` over the document's
 * authority: a route the peer changed wins whole, a route only the local
 * write changed survives, and routes never merge field-by-field across
 * CLAP and VST3 variants.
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
    const baseRoutes = input.baseValue.routesByBusId;
    const hydratedRoutes = input.hydratedValue.routesByBusId;
    const pendingRoutes = input.pendingValue.routesByBusId;
    const presenceRoutes =
        input.baseDocumentPresence !== undefined ? sanitize(input.baseDocumentPresence.slot).routesByBusId : undefined;
    const rebased: Record<string, ClapAuxReturn> = {};
    const busIds = new Set([
        ...Object.keys(baseRoutes),
        ...Object.keys(hydratedRoutes),
        ...Object.keys(pendingRoutes),
    ]);
    for (const busId of busIds) {
        const resolved = resolveRebasedRoute({
            busId,
            baseRoute: readOwnRoute(baseRoutes, busId),
            hydratedRoute: readOwnRoute(hydratedRoutes, busId),
            pendingRoute: readOwnRoute(pendingRoutes, busId),
            presenceRoutes,
        });
        if (resolved !== undefined) {
            rebased[busId] = resolved;
        }
    }
    return { routesByBusId: rebased };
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
