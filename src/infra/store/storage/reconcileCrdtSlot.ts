type MutableContainer = { [key: string]: unknown };

type UnknownRecord = Record<string, unknown>;

/**
 * Resolves the stable identity of one row of a collection, or `null` when this
 * row has none. A collection whose rows cannot all be identified uniquely is
 * reconciled as a single opaque value instead of row by row.
 */
export type CrdtEntityIdentity = (row: UnknownRecord) => string | null;

/**
 * Per-field identity overrides, keyed by the name of the field holding the
 * collection. Collections whose rows carry no `id` need one of these to be
 * reconciled row by row; without it they are replaced whole.
 */
export type CrdtEntityIdentityByField = Readonly<Record<string, CrdtEntityIdentity>>;

/**
 * What the document itself held in this slot when a write's base was captured
 * — the document, never the cache. `slot` is the raw slot content, or
 * `undefined` when the snapshot read no slot at all.
 */
export type CrdtSlotPresence = {
    readonly slot: unknown;
};

export type ReconcileCrdtSlotInput = {
    /** The live Automerge draft handed in by `change()`. */
    doc: MutableContainer;
    /** The document slot this write targets. Wire format — never renamed. */
    key: string;
    /**
     * The value this write was derived from — what the writing actor last saw
     * of the document. Rows present in the document but in neither this nor
     * `value` were never visible to this actor, so it cannot have meant to
     * delete them and they are left alone.
     */
    baseValue: unknown;
    /** The value the writing actor asked to store. */
    value: unknown;
    identityByField?: CrdtEntityIdentityByField;
    /**
     * The base-capture snapshot of this slot, deciding the one question the
     * other inputs cannot: when the document lacks a node that `baseValue`
     * carries unchanged, was the node ever the document's? A node the
     * snapshot also lacked is the writer's own stranded seed — the base knows
     * it only from the cache — and the write lands it. A node the snapshot
     * held is a peer's newer deletion and stands. Omitting the snapshot keeps
     * the deletion-respecting behavior for callers that cannot capture one.
     * The storage adapter captures it in the same instant as `baseValue` and
     * refreshes it wherever the base is re-anchored, so the two always
     * describe the same moment.
     */
    documentPresence?: CrdtSlotPresence;
};

function isUnknownRecord(value: unknown): value is UnknownRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readField(source: unknown, field: string): unknown {
    if (!isUnknownRecord(source)) {
        return undefined;
    }
    return source[field];
}

/**
 * Stands for "no base-capture snapshot was provided". It propagates through
 * the recursion so an undecided caller keeps the deletion-respecting behavior
 * at every depth, never the seed write.
 */
const uncapturedDocumentPresence = Symbol('uncaptured document presence');

/**
 * The snapshot's version of the node at `field`, or the undecided sentinel
 * when there is no snapshot to read into.
 */
function readPresenceNode(presence: unknown, field: string): unknown {
    if (presence === uncapturedDocumentPresence) {
        return uncapturedDocumentPresence;
    }
    return readField(presence, field);
}

/**
 * Equality for "has this value changed enough to be worth a document
 * operation". Scalars settle on identity alone. Two composite values compare
 * field by field, skipping every shared reference, so a local write pays for
 * no serialization of the values it compares.
 *
 * Record key order is not part of a value. Automerge reads a map's keys back
 * sorted while stores build records in declaration order, so a row a write
 * rebuilt without changing it must still read as equal to its base; otherwise
 * the write claims authorship of an untouched row and re-creates it over a
 * peer's deletion (#7473).
 */
function isSameValue(left: unknown, right: unknown): boolean {
    if (Object.is(left, right)) {
        return true;
    }
    const leftIsComposite = typeof left === 'object' && left !== null;
    const rightIsComposite = typeof right === 'object' && right !== null;
    if (!leftIsComposite || !rightIsComposite) {
        return false;
    }
    return isSameJson(left, right);
}

/**
 * Whether two values would store the same JSON, whatever their record key
 * order. Each value is read the way `JSON.stringify` writes it: `toJSON` is
 * applied (a `Date` compares as its ISO string), a non-finite number is
 * `null`, an array element that cannot be stored (`undefined`, a function, a
 * symbol, a hole) is `null`, and a record field holding one is absent.
 */
function isSameJson(left: unknown, right: unknown): boolean {
    if (left === right) {
        return true;
    }
    return isSameStoredValue(toStoredValue(left), toStoredValue(right));
}

function isSameStoredValue(left: unknown, right: unknown): boolean {
    if (left === right) {
        return true;
    }
    if (Array.isArray(left) || Array.isArray(right)) {
        return Array.isArray(left) && Array.isArray(right) && isSameJsonList(left, right);
    }
    if (isUnknownRecord(left) && isUnknownRecord(right)) {
        return isSameJsonRecord(left, right);
    }
    return false;
}

function isSameJsonList(left: readonly unknown[], right: readonly unknown[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    for (let index = 0; index < left.length; index += 1) {
        if (!isSameStoredValue(toStoredListItem(left[index]), toStoredListItem(right[index]))) {
            return false;
        }
    }
    return true;
}

function isSameJsonRecord(left: UnknownRecord, right: UnknownRecord): boolean {
    const leftFields = definedFields(left);
    if (leftFields.length !== definedFields(right).length) {
        return false;
    }
    return leftFields.every((field) => isSameJson(left[field], right[field]));
}

function definedFields(record: UnknownRecord): readonly string[] {
    return Object.keys(record).filter((field) => toStoredValue(record[field]) !== undefined);
}

/** `value` as JSON stores it, or `undefined` where JSON stores nothing. */
function toStoredValue(value: unknown): unknown {
    const serialized = hasToJson(value) ? value.toJSON() : value;
    if (typeof serialized === 'number' && !Number.isFinite(serialized)) {
        return null;
    }
    if (serialized === undefined || typeof serialized === 'function' || typeof serialized === 'symbol') {
        return undefined;
    }
    return serialized;
}

function toStoredListItem(item: unknown): unknown {
    return toStoredValue(item) ?? null;
}

function hasToJson(value: unknown): value is { toJSON: () => unknown } {
    return typeof value === 'object' && value !== null && 'toJSON' in value && typeof value.toJSON === 'function';
}

function identifyById(row: UnknownRecord): string | null {
    const id = row.id;
    if (typeof id !== 'string' || id.length === 0) {
        return null;
    }
    return id;
}

/**
 * Every row's identity in order, or `null` when the collection cannot be keyed
 * — a row that is not a record, a row with no identity, or a duplicated
 * identity. A `null` here is what routes primitive arrays, positional arrays
 * (tuning tables, pitch curves, step patterns) and id-less value rows to a
 * whole-value replace, which is the correct treatment for a collection that is
 * one logical value rather than a set of independently editable entities.
 */
function identifyRows(rows: readonly unknown[], identify: CrdtEntityIdentity): readonly string[] | null {
    const identities: string[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
        if (!isUnknownRecord(row)) {
            return null;
        }
        const identity = identify(row);
        if (identity === null || seen.has(identity)) {
            return null;
        }
        seen.add(identity);
        identities.push(identity);
    }
    return identities;
}

/**
 * Position of each identity in `order`. Identities are unique within a
 * collection that reaches placement, so no identity is overwritten.
 */
function positionsOf(order: readonly (string | null)[]): Map<string, number> {
    const positionByIdentity = new Map<string, number>();
    for (const [position, identity] of order.entries()) {
        if (identity !== null) {
            positionByIdentity.set(identity, position);
        }
    }
    return positionByIdentity;
}

function identityAt(rows: readonly unknown[], identify: CrdtEntityIdentity, index: number): string | null {
    const row = rows[index];
    if (!isUnknownRecord(row)) {
        return null;
    }
    return identify(row);
}

type ReconcileChildInput = {
    container: MutableContainer | unknown[];
    field: string | number;
    fieldName: string;
    base: unknown;
    desired: unknown;
    identityByField: CrdtEntityIdentityByField;
    /**
     * The snapshot's version of this node — a real value, `undefined` for a
     * proven absence, or the undecided sentinel when the caller provided no
     * snapshot.
     */
    presence: unknown;
};

/**
 * Automerge 3.5 bulk hydration can import nextDown(1) as integer zero. Only
 * composites just accepted by reconciliation come here: re-emit their finite
 * fractional leaves through the exact scalar proxy path in this same change.
 * Integer leaves stay bulk-imported, including its signed-zero representation.
 */
function writeAssignedFractionalLeaves(written: unknown, intended: unknown): void {
    if (written === intended) {
        return;
    }
    if (Array.isArray(written) && Array.isArray(intended)) {
        for (const [index, value] of intended.entries()) {
            if (typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value)) {
                written[index] = value;
            } else {
                writeAssignedFractionalLeaves(written[index], value);
            }
        }
        return;
    }
    if (!isUnknownRecord(written) || !isUnknownRecord(intended)) {
        return;
    }
    for (const [field, value] of Object.entries(intended)) {
        // Re-emission only owns fields installed by the accepted composite assignment.
        if (!Object.hasOwn(written, field)) {
            continue;
        }
        if (typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value)) {
            written[field] = value;
        } else {
            writeAssignedFractionalLeaves(written[field], value);
        }
    }
}

/**
 * A collection is addressed by numeric index and a map by string key; the two
 * never cross. Keeping the pairing in the narrowing rather than in a cast means
 * a mismatch is a type error at the call site instead of a silent write to the
 * wrong shape.
 */
function writeChild(container: MutableContainer | unknown[], field: string | number, value: unknown): void {
    if (Array.isArray(container) && typeof field === 'number') {
        container[field] = value;
        writeAssignedFractionalLeaves(container[field], value);
        return;
    }
    if (!Array.isArray(container) && typeof field === 'string') {
        container[field] = value;
        writeAssignedFractionalLeaves(container[field], value);
        return;
    }
    throw new Error('CRDT slot reconciliation addressed a container with the wrong key kind');
}

function readChild(container: MutableContainer | unknown[], field: string | number): unknown {
    if (Array.isArray(container) && typeof field === 'number') {
        return container[field];
    }
    if (!Array.isArray(container) && typeof field === 'string') {
        return container[field];
    }
    throw new Error('CRDT slot reconciliation addressed a container with the wrong key kind');
}

function isSameJsonScalar(base: unknown, desired: unknown, presence: unknown): boolean {
    const isJsonScalar =
        base === null ||
        typeof base === 'string' ||
        typeof base === 'boolean' ||
        (typeof base === 'number' && Number.isFinite(base));
    return isJsonScalar && Object.is(base, desired) && Object.is(base, presence);
}

function hasMatchingPlainShape(base: object, desired: object, presence: object): boolean {
    const prototype = Array.isArray(base) ? Array.prototype : Object.prototype;
    return (
        Object.getPrototypeOf(base) === prototype &&
        Object.getPrototypeOf(desired) === prototype &&
        Object.getPrototypeOf(presence) === prototype
    );
}

function hasDenseArrayLayout(base: unknown[], desired: object, presence: object, keyCount: number): boolean {
    if (!Array.isArray(desired) || !Array.isArray(presence)) {
        return false;
    }
    if (keyCount !== base.length + 1 || base.length !== desired.length || base.length !== presence.length) {
        return false;
    }
    for (let index = 0; index < base.length; index += 1) {
        if (!Object.hasOwn(base, index)) {
            return false;
        }
    }
    return true;
}

function matchingCapturedField(base: object, desired: object, presence: object, key: string): boolean {
    const left = Object.getOwnPropertyDescriptor(base, key);
    const middle = Object.getOwnPropertyDescriptor(desired, key);
    const right = Object.getOwnPropertyDescriptor(presence, key);
    if (!left || !middle || !right || !left.enumerable || !middle.enumerable || !right.enumerable) {
        return false;
    }
    if (!('value' in left) || !('value' in middle) || !('value' in right)) {
        return false;
    }
    return isCompleteCapturedSubtree(left.value, middle.value, right.value);
}

function isObject(value: unknown): value is object {
    return typeof value === 'object' && value !== null;
}

function matchingCapturedKeys(base: object, desired: object, presence: object, keys: PropertyKey[]): boolean {
    for (const key of keys) {
        if (typeof key !== 'string') {
            return false;
        }
        if (Array.isArray(base) && key === 'length') {
            continue;
        }
        if (!matchingCapturedField(base, desired, presence, key)) {
            return false;
        }
    }
    return true;
}

/** Prove the detached capture contains exactly the writer's plain JSON subtree. */
function isCompleteCapturedSubtree(base: unknown, desired: unknown, presence: unknown): boolean {
    if (!isObject(base)) {
        return isSameJsonScalar(base, desired, presence);
    }
    if (!isObject(desired) || !isObject(presence) || !hasMatchingPlainShape(base, desired, presence)) {
        return false;
    }
    const keys = Reflect.ownKeys(base);
    if (Reflect.ownKeys(desired).length !== keys.length || Reflect.ownKeys(presence).length !== keys.length) {
        return false;
    }
    if (Array.isArray(base) && !hasDenseArrayLayout(base, desired, presence, keys.length)) {
        return false;
    }
    return matchingCapturedKeys(base, desired, presence, keys);
}

function canSkipUnchangedChild(base: unknown, desired: unknown, presence: unknown): boolean {
    return presence === uncapturedDocumentPresence
        ? isSameValue(base, desired)
        : isCompleteCapturedSubtree(base, desired, presence);
}

function reconcileChild(input: ReconcileChildInput): void {
    const { container, field, fieldName, base, desired, identityByField, presence } = input;
    if (canSkipUnchangedChild(base, desired, presence)) {
        return;
    }
    const current = readChild(container, field);

    // A desired value identical to this write's base is not this writer's
    // edit. A deferred write flushed late (an undo's whole-state snapshot, a
    // burst's last frame) can be stale against a document that moved since —
    // a peer's concurrent change this writer never saw — and writing the
    // writer's unchanged copy back would clobber that change. Only a field
    // the writer actually changed relative to its base is its to write; the
    // document's current value is newer truth wherever the writer owns no
    // delta (#4858).
    //
    // Absence is two different facts, and only the base-capture snapshot
    // tells them apart. A node the snapshot held but the document now lacks
    // moved between that capture and this flush — a peer's concurrent
    // deletion — and re-creating it would resurrect it, the map-key form of
    // the clobber the row-membership guard in `placeRows` prevents. A node
    // the snapshot provably lacked is the writer's own stranded seed: the
    // base knows it only from the cache (a deferred write retained as the
    // effective baseline, a seed flushed before the document held its slot),
    // no document ever held it, and skipping would strand it outside the
    // document for the next projection to erase. Without a snapshot the
    // absence stays undecided and the deletion-respecting behavior stands.
    if (isSameValue(base, desired)) {
        if (current === undefined) {
            if (desired !== undefined && presence === undefined) {
                writeChild(container, field, desired);
            }
            return;
        }
        // The document holds this node and the writer carries no delta on it,
        // so the node's own value is not its to write. A captured snapshot can
        // still witness a seed deeper in — a node the base carried unchanged,
        // the document still lacks, and no document ever held — so the walk
        // continues below an unchanged value wherever a snapshot rides. A
        // whole-slot write retained as a deferred baseline then seeds exactly
        // like one whose changed sibling would have carried it down. Without a
        // snapshot every nested absence stays undecided and the early return
        // keeps the whole subtree untouched.
        reconcileEqualNode({
            container,
            field,
            fieldName,
            current,
            base,
            desired,
            presence,
            identityByField,
        });
        return;
    }

    if (isUnknownRecord(desired) && isUnknownRecord(current)) {
        reconcileRecord({ target: current, base, desired, presence, identityByField });
        return;
    }

    if (Array.isArray(desired) && Array.isArray(current)) {
        reconcileCollection({
            container,
            field,
            fieldName,
            current,
            base,
            desired,
            presence,
            identityByField,
        });
        return;
    }

    if (isSameValue(current, desired)) {
        return;
    }

    writeChild(container, field, desired);
}

type ReconcileEqualNodeInput = {
    container: MutableContainer | unknown[];
    field: string | number;
    fieldName: string;
    /** The document's live node whose children the unchanged write may still seed. */
    current: unknown;
    base: unknown;
    desired: unknown;
    /** The snapshot's version of this node — never the undecided sentinel. */
    presence: unknown;
    identityByField: CrdtEntityIdentityByField;
};

/**
 * Continues an unchanged write one level down, where the ownership law leaves
 * exactly one effect available: the seed landing.
 *
 * Reached only when the writer's desired node equals its base, so every
 * descendant is equal too and no deletion, replacement, reorder, or membership
 * change can be this writer's — `reconcileRecord` removes only fields its base
 * carried, and an identified collection's membership loop requires a base row
 * while its placement applies only where the writer's order moved. What the
 * walk can still do is land stranded seeds: a record field or a base-carried
 * row the snapshot provably lacked, which skipping would strand outside the
 * document for the next projection to erase. A collection that is one logical
 * value rather than identified rows gets no walk: the writer owns no delta on
 * it, and its whole-value replace would clobber wherever the document's copy
 * moved past the base.
 */
function reconcileEqualNode(input: ReconcileEqualNodeInput): void {
    const { container, field, fieldName, current, base, desired, presence, identityByField } = input;
    if (isUnknownRecord(desired) && isUnknownRecord(current)) {
        reconcileRecord({ target: current, base, desired, presence, identityByField });
        return;
    }
    if (Array.isArray(desired) && Array.isArray(current)) {
        const identify = identityByField[fieldName] ?? identifyById;
        if (identifyRows(desired, identify) === null || identifyRows(current, identify) === null) {
            return;
        }
        reconcileCollection({
            container,
            field,
            fieldName,
            current,
            base,
            desired,
            presence,
            identityByField,
        });
    }
}

type ReconcileRecordInput = {
    target: UnknownRecord;
    base: unknown;
    desired: UnknownRecord;
    /** The snapshot's version of `target`. */
    presence: unknown;
    identityByField: CrdtEntityIdentityByField;
};

function reconcileRecord(input: ReconcileRecordInput): void {
    const { target, base, desired, presence, identityByField } = input;

    for (const [field, desiredField] of Object.entries(desired)) {
        reconcileChild({
            container: target,
            field,
            fieldName: field,
            base: readField(base, field),
            desired: desiredField,
            identityByField,
            presence: readPresenceNode(presence, field),
        });
    }

    for (const field of Object.keys(target)) {
        if (Object.hasOwn(desired, field)) {
            continue;
        }
        // Only a field this actor actually saw can have been removed by it. A
        // field it never saw belongs to another actor's concurrent write, or
        // to content this build's projection could not read, and dropping it
        // here would delete it for every peer.
        if (!isUnknownRecord(base) || !Object.hasOwn(base, field)) {
            continue;
        }
        delete target[field];
    }
}

type ReconcileCollectionInput = {
    container: MutableContainer | unknown[];
    field: string | number;
    fieldName: string;
    current: unknown[];
    base: unknown;
    desired: readonly unknown[];
    /** The snapshot's version of this collection. */
    presence: unknown;
    identityByField: CrdtEntityIdentityByField;
};

function reconcileCollection(input: ReconcileCollectionInput): void {
    const { container, field, fieldName, current, base, desired, presence, identityByField } = input;
    const identify = identityByField[fieldName] ?? identifyById;

    const desiredIdentities = identifyRows(desired, identify);
    const currentIdentities = identifyRows(current, identify);
    if (desiredIdentities === null || currentIdentities === null) {
        if (isSameValue(current, desired)) {
            return;
        }
        writeChild(container, field, desired);
        return;
    }

    const baseRows = Array.isArray(base) ? base : null;
    const baseIdentities = baseRows ? identifyRows(baseRows, identify) : null;
    const baseIdentitySet = new Set(baseIdentities ?? []);
    const desiredIdentitySet = new Set(desiredIdentities);
    const baseRowByIdentity = rowsByIdentity(baseRows, baseIdentities);

    // The snapshot's rows, indexed the same way. A collection is a seed
    // witness only where the snapshot could actually be read row by row; a
    // snapshot shaped differently from the store's own wire form reads as
    // though it held nothing, which lands the seed.
    const presenceRows = Array.isArray(presence) ? presence : null;
    const snapshotRowByIdentity = rowsByIdentity(
        presenceRows,
        presenceRows ? identifyRows(presenceRows, identify) : null
    );

    // Rows this actor saw and then dropped are genuine deletions. Rows it never
    // saw are another actor's, or content its own projection rejected, and are
    // preserved — this is what stops one ordinary edit from wiping a row the
    // writer never had in hand.
    let deletionStart = -1;
    let deletionCount = 0;
    const deleteRun = (): void => {
        if (deletionCount === 0) {
            return;
        }
        current.splice(deletionStart, deletionCount);
        deletionStart = -1;
        deletionCount = 0;
    };
    for (let index = current.length - 1; index >= 0; index -= 1) {
        const identity = currentIdentities[index];
        if (identity !== undefined && baseIdentitySet.has(identity) && !desiredIdentitySet.has(identity)) {
            deletionStart = index;
            deletionCount += 1;
            continue;
        }
        deleteRun();
    }
    deleteRun();

    // Index once rather than scanning the collection per desired row. This runs
    // on every slot write in the application, and nested collections compound.
    const currentIndexByIdentity = indexCollection(current, identify);

    for (const [desiredIndex, identity] of desiredIdentities.entries()) {
        const currentIndex = currentIndexByIdentity.get(identity);
        if (currentIndex === undefined) {
            continue;
        }
        let rowPresence: unknown = snapshotRowByIdentity.get(identity);
        if (presence === uncapturedDocumentPresence) {
            rowPresence = uncapturedDocumentPresence;
        }
        reconcileChild({
            container: current,
            field: currentIndex,
            fieldName,
            base: baseRowByIdentity.get(identity),
            desired: desired[desiredIndex],
            identityByField,
            presence: rowPresence,
        });
    }

    placeRows({
        current,
        identify,
        desired,
        desiredIdentities,
        baseIdentities,
        currentIndexByIdentity,
        desiredIdentitySet,
        baseIdentitySet,
        baseRowByIdentity,
        presence,
        snapshotRowByIdentity,
    });
}

function indexCollection(rows: readonly unknown[], identify: CrdtEntityIdentity): Map<string, number> {
    const indexByIdentity = new Map<string, number>();
    for (const [index, row] of rows.entries()) {
        if (!isUnknownRecord(row)) {
            continue;
        }
        const identity = identify(row);
        if (identity !== null) {
            indexByIdentity.set(identity, index);
        }
    }
    return indexByIdentity;
}

/** Rows of an identifiable collection, indexed by identity in collection order. */
function rowsByIdentity(rows: readonly unknown[] | null, identities: readonly string[] | null): Map<string, unknown> {
    const rowByIdentity = new Map<string, unknown>();
    if (!rows || !identities) {
        return rowByIdentity;
    }
    for (const [index, identity] of identities.entries()) {
        rowByIdentity.set(identity, rows[index]);
    }
    return rowByIdentity;
}

/**
 * Indices of a longest strictly increasing subsequence of `values`.
 *
 * Used to pick the largest set of rows already in the writer's intended
 * relative order, so a reorder moves the fewest elements it possibly can.
 */
function longestIncreasingRun(values: readonly number[]): readonly number[] {
    const tails: number[] = [];
    const previous: number[] = Array.from({ length: values.length }, () => -1);
    for (let index = 0; index < values.length; index += 1) {
        const value = values[index] ?? 0;
        let low = 0;
        let high = tails.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            const candidate = values[tails[mid] ?? 0] ?? 0;
            if (candidate < value) {
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        if (low > 0) {
            previous[index] = tails[low - 1] ?? -1;
        }
        tails[low] = index;
    }

    const run: number[] = [];
    let cursor = tails.length > 0 ? (tails[tails.length - 1] ?? -1) : -1;
    while (cursor >= 0) {
        run.push(cursor);
        cursor = previous[cursor] ?? -1;
    }
    return run.reverse();
}

type PlaceRowsInput = {
    current: unknown[];
    identify: CrdtEntityIdentity;
    desired: readonly unknown[];
    desiredIdentities: readonly string[];
    baseIdentities: readonly string[] | null;
    currentIndexByIdentity: ReadonlyMap<string, number>;
    desiredIdentitySet: ReadonlySet<string>;
    baseIdentitySet: ReadonlySet<string>;
    baseRowByIdentity: ReadonlyMap<string, unknown>;
    /** The snapshot's version of this collection, or the undecided sentinel. */
    presence: unknown;
    snapshotRowByIdentity: ReadonlyMap<string, unknown>;
};

/**
 * Insert rows the document lacks, and apply the writer's ordering by moving as
 * few existing rows as possible.
 *
 * Ordering is load-bearing in several slots — device and MIDI-FX chains,
 * beat-sorted tempo and time-signature maps — so a local reorder has to reach
 * the document. Automerge resolves concurrent list operations by element
 * identity and offers no move primitive, so the only way to relocate a row is
 * to remove it and insert it again, which necessarily mints a new element and
 * discards a peer's concurrent edit to *that* row.
 *
 * Writing the writer's own row value into each displaced position instead is
 * strictly worse: it competes with a peer's concurrent field write on whatever
 * element already occupies that position and resolves last-writer-wins, so
 * moving one row to the front silently discarded concurrent edits to every row
 * it pushed along. One user dragging a device up the chain would drop another
 * user's knob tweak on a device that never moved.
 *
 * So the rows already in the writer's intended relative order are pinned, and
 * only the genuine movers are removed and re-inserted. The blast radius of a
 * reorder is then exactly the rows the user actually moved.
 *
 * Placement is bounded by an order delta, the same ownership law that bounds
 * membership: when the writer's desired order equals its base order, it moved
 * nothing, so every row the document holds keeps its position and the write
 * degenerates to inserts — a row the writer changed or added, absent from the
 * document, still lands. Relocation applies only where the writer's order
 * differs from its base's, since reordering rows the writer never moved would
 * just undo a peer's concurrent reorder.
 */
function placeRows(input: PlaceRowsInput): void {
    const {
        current,
        identify,
        desired,
        desiredIdentities,
        baseIdentities,
        currentIndexByIdentity,
        desiredIdentitySet,
        baseIdentitySet,
        baseRowByIdentity,
        presence,
        snapshotRowByIdentity,
    } = input;

    const writerReordered = !(
        baseIdentities !== null &&
        baseIdentities.length === desiredIdentities.length &&
        baseIdentities.every((identity, index) => identity === desiredIdentities[index])
    );

    const presentDesiredIndices: number[] = [];
    for (const [desiredIndex, identity] of desiredIdentities.entries()) {
        if (currentIndexByIdentity.has(identity)) {
            presentDesiredIndices.push(desiredIndex);
        }
    }

    // Rank each present row by where it currently sits; the longest increasing
    // run over those positions is the largest set already correctly ordered.
    // A writer that reordered nothing pins every row it sees instead: without
    // an order delta of its own, no row is its to relocate.
    const currentPositions = presentDesiredIndices.map(
        (desiredIndex) => currentIndexByIdentity.get(desiredIdentities[desiredIndex] ?? '') ?? 0
    );
    const pinned = new Set<string>();
    if (writerReordered) {
        for (const runIndex of longestIncreasingRun(currentPositions)) {
            const desiredIndex = presentDesiredIndices[runIndex];
            if (desiredIndex === undefined) {
                continue;
            }
            const identity = desiredIdentities[desiredIndex];
            if (identity !== undefined) {
                pinned.add(identity);
            }
        }
    } else {
        for (const identity of currentIndexByIdentity.keys()) {
            pinned.add(identity);
        }
    }

    // Remove only the writer's own rows that have to move. Pinned rows keep
    // their element, and with it any concurrent edit a peer is making to them.
    // A row the writer never had in hand is not its to relocate, so it stays
    // exactly where it is.
    const keptInReverse: (string | null)[] = [];
    for (let index = current.length - 1; index >= 0; index -= 1) {
        const identity = identityAt(current, identify, index);
        if (identity === null || pinned.has(identity) || !desiredIdentitySet.has(identity)) {
            keptInReverse.push(identity);
            continue;
        }
        current.splice(index, 1);
    }

    // The identity order of `current`, kept as plain data. Reading it back
    // from the live list costs a proxy allocation and WASM reads per element,
    // so the walk below consults this mirror and applies every insert to both.
    const order = keptInReverse.reverse();
    let positionByIdentity = positionsOf(order);
    let positionsStale = false;

    // Walk the writer's order, placing anything not already positioned right
    // after the previously placed row.
    let previousIndex = -1;
    for (const [desiredIndex, identity] of desiredIdentities.entries()) {
        if (pinned.has(identity)) {
            if (positionsStale) {
                positionByIdentity = positionsOf(order);
                positionsStale = false;
            }
            previousIndex = positionByIdentity.get(identity) ?? -1;
            continue;
        }
        if (
            isPeerDeletedUnchangedRow({
                desiredRow: desired[desiredIndex],
                identity,
                currentIndexByIdentity,
                baseIdentitySet,
                baseRowByIdentity,
                presence,
                snapshotRowByIdentity,
            })
        ) {
            continue;
        }
        const insertAt = Math.min(previousIndex + 1, order.length);
        current.splice(insertAt, 0, desired[desiredIndex]);
        writeAssignedFractionalLeaves(current[insertAt], desired[desiredIndex]);
        order.splice(insertAt, 0, identity);
        positionsStale = true;
        previousIndex = insertAt;
    }
}

type PeerDeletedUnchangedRowInput = {
    desiredRow: unknown;
    identity: string;
    currentIndexByIdentity: ReadonlyMap<string, number>;
    baseIdentitySet: ReadonlySet<string>;
    baseRowByIdentity: ReadonlyMap<string, unknown>;
    /** The snapshot's version of this collection, or the undecided sentinel. */
    presence: unknown;
    snapshotRowByIdentity: ReadonlyMap<string, unknown>;
};

/**
 * A desired row the document lacks is this write's to place only when the
 * writer owns a delta on it. A row its base also carried, with identical
 * content, is not: the document's absence is a peer's concurrent deletion
 * this write never saw, and re-inserting the unchanged copy would resurrect
 * it — the row-membership form of the law that skips a field whose desired
 * value equals its base. The base-capture snapshot decides which absence this
 * is: a row the snapshot held stands, one the snapshot provably lacked is the
 * writer's own stranded seed and is inserted. A row the base lacks is this
 * writer's own add; a row whose content differs from its base carries this
 * writer's change. All three insert.
 */
function isPeerDeletedUnchangedRow(input: PeerDeletedUnchangedRowInput): boolean {
    const {
        desiredRow,
        identity,
        currentIndexByIdentity,
        baseIdentitySet,
        baseRowByIdentity,
        presence,
        snapshotRowByIdentity,
    } = input;
    if (currentIndexByIdentity.has(identity)) {
        return false;
    }
    if (!baseIdentitySet.has(identity)) {
        return false;
    }
    if (!isSameValue(baseRowByIdentity.get(identity), desiredRow)) {
        return false;
    }
    return presence === uncapturedDocumentPresence || snapshotRowByIdentity.has(identity);
}

/**
 * Apply a store's value to its document slot as the rows it actually changed,
 * rather than as a replacement of the whole slot.
 *
 * A whole-slot assignment tells Automerge "one actor rewrote this entire
 * collection" when the truth is "one row changed". Two peers editing different
 * rows of the same slot then destroy each other's edit on merge, on the same
 * build, with no sanitizer and no version skew involved. Reconciling in place
 * expresses each write as the operations it really is, so concurrent edits to
 * distinct rows converge.
 *
 * Three inputs, not two: the document holds rows the writer may never have
 * seen — inserted concurrently by a peer, or rejected by this build's
 * projection and therefore missing from the value it wrote back. Deletion is
 * inferred from `baseValue`, the value this write was derived from, so only a
 * row the writer actually had in hand can be removed by it. The same base also
 * bounds what a write may overwrite: a value identical to its base carries no
 * delta of this writer's own, so wherever the document has moved past that
 * base — a peer's concurrent edit or deletion a deferred write never saw,
 * including the node's absence — the document stands and the stale copy is
 * not written (#4858). The law reaches row membership too: a desired row
 * carried unchanged from a base that also had it is not re-inserted when the
 * document lacks it, since that absence is a peer's newer deletion; only a
 * row the base lacked or one the writer changed is this write's to insert.
 * And it reaches row order: a writer whose desired order equals its base
 * order moved nothing, so existing rows keep their document positions, and
 * only a write whose order differs from its base applies its placement.
 *
 * Absence alone cannot tell a peer's newer deletion from the writer's own
 * stranded seed, so `documentPresence` — what the document itself held when
 * the write's base was captured — decides: an absent node the snapshot also
 * lacked lands, one the snapshot held stands. Omitting it keeps the
 * deletion-respecting behavior for callers that cannot capture the snapshot.
 * The snapshot carries that decision below an unchanged value too: a write
 * whose desired slot equals its base still walks its subtree under a captured
 * snapshot, so a seed nested inside an unchanged slot lands exactly as one
 * beside a changed sibling does, while a node the snapshot held stays deleted.
 *
 * Collections whose rows carry no stable identity are replaced whole. That is
 * deliberate: a tuning table, a pitch curve and a step pattern are one logical
 * value indexed by position, not a set of independently editable entities, and
 * keying them by position would merge two peers' unrelated edits into a value
 * neither wrote.
 */
export function reconcileCrdtSlot(input: ReconcileCrdtSlotInput): void {
    const { doc, key, baseValue, value, identityByField = {}, documentPresence } = input;
    reconcileChild({
        container: doc,
        field: key,
        fieldName: key,
        base: baseValue,
        desired: value,
        identityByField,
        presence: documentPresence === undefined ? uncapturedDocumentPresence : documentPresence.slot,
    });
}
