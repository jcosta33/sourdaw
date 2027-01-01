import { createRawSessionStorage } from '#/infra/store/storage/createRawSessionStorage';
import { type AppAction, type ForwardOrigin } from '#/utils/handlerContract';

import { type ActionUndoEntry, isActionEntry, type UndoEntry, type UndoSource } from '../models/UndoEntry';

const undoSessionStorage = createRawSessionStorage('sourdaw-undo-session');
const MAX_UNDO_PERSIST = 100;

/**
 * What the live command registry says one action type currently is: the
 * operation version it executes at, and whether a stored argument payload
 * still matches its argument contract. Injected at hydration because the store
 * layer may not import the use-case layer, where the generated schemas live.
 */
export type SessionActionContract = {
    readonly actionType: string;
    readonly operationVersion: number;
    /**
     * Forward contracts are allowed to begin a persisted undo entry. Internal
     * replay contracts exist as an inverse or redo of such an entry, and begin
     * one only when they carry `validateEntry`: an entry a local write records
     * with an internal action as its forward (a recorded automation pass) is
     * kept only when its owner recognises the whole entry.
     */
    readonly role: 'forward' | 'internal-replay';
    readonly validateArguments: (payload: unknown) => boolean;
    readonly validateEntry?: (entry: SessionActionEntry) => boolean;
    /**
     * Runs on each entry the forward contract begins once hydration keeps it, so its owner can
     * re-establish replay state that lives only in memory. Never called on the write side.
     */
    readonly restoreEntry?: (entry: SessionActionEntry) => void;
};

export type SessionActionEntry = Pick<ActionUndoEntry, 'action' | 'inverseAction' | 'redoAction' | 'forwardOrigin'>;

export type UndoSessionStacks = {
    past: UndoEntry[];
    future: UndoEntry[];
    /** The project these stacks were hydrated against, or `undefined` for a
     *  mirror written before identity tagging existed or with no known owner. */
    projectId: string | undefined;
    /** The document witness recorded alongside `projectId`; `undefined` under
     *  the same conditions. */
    witness: string | undefined;
};

type PersistableUndoStacks = {
    readonly past: readonly UndoEntry[];
    readonly future: readonly UndoEntry[];
    readonly projectId: string | undefined;
    readonly witness: string | undefined;
};

type SerializedActionUndoEntry = ActionUndoEntry & {
    actionOperationVersion: number;
    inverseActionOperationVersion?: number;
    redoActionOperationVersion?: number;
};

let sessionActionContracts: ReadonlyMap<string, SessionActionContract> | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUndoSource(value: unknown): value is UndoSource {
    return value === 'manual' || value === 'prompt' || value === 'voice' || value === 'ai';
}

function readForwardOrigin(value: unknown): ForwardOrigin | undefined | null {
    if (!isRecord(value)) {
        return null;
    }
    if (value.forwardOrigin === undefined) {
        return undefined;
    }
    return value.forwardOrigin === 'revert' ? 'revert' : null;
}

function isSerializableActionEntry(entry: UndoEntry): entry is ActionUndoEntry {
    return isActionEntry(entry) && readForwardOrigin(entry) !== null;
}

function getActionContract(action: unknown): SessionActionContract | null {
    if (!isRecord(action) || typeof action.type !== 'string') {
        return null;
    }
    return sessionActionContracts?.get(action.type) ?? null;
}

function canBeginEntry(contract: SessionActionContract): boolean {
    return contract.role === 'forward' || contract.validateEntry !== undefined;
}

/** The contract a stored action replays under, or null; a forward action needs one that may begin an entry. */
function getReplayContract(action: unknown, beginsEntry: boolean): SessionActionContract | null {
    const contract = getActionContract(action);
    if (contract === null || (beginsEntry && !canBeginEntry(contract))) {
        return null;
    }
    return contract;
}

function getCurrentOperationVersion(action: unknown, beginsEntry = false): number | null {
    return getReplayContract(action, beginsEntry)?.operationVersion ?? null;
}

function getStoredOperationVersion(value: Record<string, unknown>, key: string): number | null | undefined {
    const version = value[key];
    if (version === undefined) {
        return undefined;
    }
    if (!Number.isSafeInteger(version) || (version as number) < 1) {
        return null;
    }
    return version as number;
}

/**
 * A stored action is replayable only when the registry still executes its type
 * at the recorded operation version AND its arguments still satisfy that
 * type's current argument contract. The version alone proves nothing: an
 * argument shape can change without anyone bumping a version, and replaying an
 * inverse whose payload no longer parses corrupts the project it claims to
 * restore. An action declared without a payload validates against the empty
 * argument record its schema describes.
 */
function actionMatchesCurrentContract(
    action: unknown,
    storedVersion: number | undefined,
    beginsEntry = false
): action is AppAction {
    if (!isRecord(action)) {
        return false;
    }
    const contract = getReplayContract(action, beginsEntry);
    if (contract === null || (storedVersion ?? 1) !== contract.operationVersion) {
        return false;
    }
    return contract.validateArguments(action.payload === undefined ? {} : action.payload);
}

function serializeSessionActionEntry(entry: UndoEntry): SerializedActionUndoEntry | null {
    if (!isSerializableActionEntry(entry)) {
        return null;
    }
    const actionOperationVersion = getCurrentOperationVersion(entry.action, true);
    if (actionOperationVersion === null) {
        return null;
    }
    const inverseActionOperationVersion =
        entry.inverseAction === null ? null : getCurrentOperationVersion(entry.inverseAction);
    if (entry.inverseAction !== null && inverseActionOperationVersion === null) {
        return null;
    }
    const redoActionOperationVersion =
        entry.redoAction === undefined ? null : getCurrentOperationVersion(entry.redoAction);
    if (entry.redoAction !== undefined && redoActionOperationVersion === null) {
        return null;
    }
    const forwardContract = getActionContract(entry.action);
    const inverseContract = entry.inverseAction === null ? null : getActionContract(entry.inverseAction);
    const redoContract = entry.redoAction === undefined ? null : getActionContract(entry.redoAction);
    const requiresWholeEntryValidation =
        inverseContract?.role === 'internal-replay' || redoContract?.role === 'internal-replay';
    if (
        (requiresWholeEntryValidation && forwardContract?.validateEntry === undefined) ||
        (forwardContract?.validateEntry !== undefined && !forwardContract.validateEntry(entry))
    ) {
        return null;
    }

    return {
        ...entry,
        actionOperationVersion,
        ...(inverseActionOperationVersion === null ? {} : { inverseActionOperationVersion }),
        ...(redoActionOperationVersion === null ? {} : { redoActionOperationVersion }),
    };
}

function getOptionalString(value: Record<string, unknown>, key: string): string | null | undefined {
    const maybeString = value[key];
    if (maybeString === undefined) {
        return undefined;
    }
    if (typeof maybeString !== 'string') {
        return null;
    }
    return maybeString;
}

type StoredActionEntryFields = {
    readonly record: Record<string, unknown>;
    readonly id: string;
    readonly label: string;
    readonly timestamp: number;
    readonly forwardOrigin: ForwardOrigin | undefined;
};

function readStoredActionEntryFields(value: unknown): StoredActionEntryFields | null {
    if (!isRecord(value)) {
        return null;
    }
    if (value.kind !== undefined && value.kind !== 'action') {
        return null;
    }
    if (typeof value.id !== 'string' || typeof value.label !== 'string') {
        return null;
    }
    if (typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) {
        return null;
    }
    const forwardOrigin = readForwardOrigin(value);
    if (forwardOrigin === null) {
        return null;
    }
    return { record: value, id: value.id, label: value.label, timestamp: value.timestamp, forwardOrigin };
}

function getPersistedGroupId(value: unknown): string | undefined {
    return isRecord(value) && typeof value.groupId === 'string' ? value.groupId : undefined;
}

function getReachableUnitEnd(values: readonly unknown[], start: number): number {
    const groupId = getPersistedGroupId(values[start]);
    if (groupId === undefined) {
        return start + 1;
    }
    let end = start + 1;
    while (end < values.length && getPersistedGroupId(values[end]) === groupId) {
        end += 1;
    }
    return end;
}

function sanitizeStoredEntry(value: unknown): ActionUndoEntry | null {
    const fields = readStoredActionEntryFields(value);
    if (fields === null) {
        return null;
    }
    const { record, id, label, timestamp, forwardOrigin } = fields;

    const action = record.action;
    const actionOperationVersion = getStoredOperationVersion(record, 'actionOperationVersion');
    if (actionOperationVersion === null || !actionMatchesCurrentContract(action, actionOperationVersion, true)) {
        return null;
    }

    const storedInverseAction = record.inverseAction;
    const inverseActionOperationVersion = getStoredOperationVersion(record, 'inverseActionOperationVersion');
    if (inverseActionOperationVersion === null) {
        return null;
    }
    let inverseAction: AppAction | null;
    if (storedInverseAction === null) {
        if (inverseActionOperationVersion !== undefined) {
            return null;
        }
        inverseAction = null;
    } else if (actionMatchesCurrentContract(storedInverseAction, inverseActionOperationVersion)) {
        inverseAction = storedInverseAction;
    } else {
        return null;
    }

    const storedRedoAction = record.redoAction;
    const redoActionOperationVersion = getStoredOperationVersion(record, 'redoActionOperationVersion');
    if (redoActionOperationVersion === null) {
        return null;
    }
    let redoAction: AppAction | undefined;
    if (storedRedoAction === undefined) {
        if (redoActionOperationVersion !== undefined) {
            return null;
        }
        redoAction = undefined;
    } else if (actionMatchesCurrentContract(storedRedoAction, redoActionOperationVersion)) {
        redoAction = storedRedoAction;
    } else {
        return null;
    }

    const source = record.source ?? 'manual';
    if (!isUndoSource(source)) {
        return null;
    }

    const groupId = getOptionalString(record, 'groupId');
    if (groupId === null) {
        return null;
    }

    const groupLabel = getOptionalString(record, 'groupLabel');
    if (groupLabel === null) {
        return null;
    }

    const entry: ActionUndoEntry = {
        id,
        kind: 'action',
        label,
        action,
        inverseAction,
        timestamp,
        source,
    };

    if (groupId !== undefined) {
        entry.groupId = groupId;
    }
    if (groupLabel !== undefined) {
        entry.groupLabel = groupLabel;
    }
    if (redoAction !== undefined) {
        entry.redoAction = redoAction;
    }
    if (forwardOrigin !== undefined) {
        entry.forwardOrigin = forwardOrigin;
    }

    const forwardContract = getActionContract(action);
    const inverseContract = inverseAction === null ? null : getActionContract(inverseAction);
    const redoContract = redoAction === undefined ? null : getActionContract(redoAction);
    const requiresWholeEntryValidation =
        inverseContract?.role === 'internal-replay' || redoContract?.role === 'internal-replay';
    const validateEntry = forwardContract?.validateEntry;
    if (
        (requiresWholeEntryValidation && validateEntry === undefined) ||
        (validateEntry !== undefined && !validateEntry(entry))
    ) {
        return null;
    }

    return entry;
}

/**
 * Both stacks are consumed from the end nearest the present: undo pops the
 * tail of `past`, redo takes the head of `future`. An entry that fails to
 * convert therefore strands everything beyond it — stepping over the hole
 * would apply an inverse out of order — so only the unbroken run adjacent to
 * the present is kept, on both the read side (an entry that no longer
 * parses) and the write side (an entry, e.g. a `kind: 'callback'` entry, that
 * has no serializable form at all).
 */
function reachableRunFromPresent<TInput, TOutput>(
    values: readonly TInput[],
    nearestFirst: boolean,
    toOutput: (value: TInput) => TOutput | null,
    limit: number = Number.POSITIVE_INFINITY
): TOutput[] {
    const ordered = nearestFirst ? values : [...values].reverse();
    const reachable: TOutput[] = [];
    let start = 0;
    while (start < ordered.length) {
        const end = getReachableUnitEnd(ordered, start);
        if (reachable.length + (end - start) > limit) {
            break;
        }
        const unit: TOutput[] = [];
        for (const value of ordered.slice(start, end)) {
            const output = toOutput(value);
            if (output === null) {
                return nearestFirst ? reachable : reachable.reverse();
            }
            unit.push(output);
        }
        reachable.push(...unit);
        start = end;
    }
    return nearestFirst ? reachable : reachable.reverse();
}

function sanitizeReachableEntries(values: unknown[], nearestFirst: boolean): ActionUndoEntry[] {
    const entries = reachableRunFromPresent(values, nearestFirst, sanitizeStoredEntry);
    for (const entry of entries) {
        getActionContract(entry.action)?.restoreEntry?.(entry);
    }
    return entries;
}

function readStoredProjectId(value: Record<string, unknown>): string | undefined {
    const projectId = value.projectId;
    return typeof projectId === 'string' && projectId.length > 0 ? projectId : undefined;
}

function readStoredWitness(value: Record<string, unknown>): string | undefined {
    const witness = value.witness;
    return typeof witness === 'string' && witness.length > 0 ? witness : undefined;
}

function readStoredStacks(serialized: string | null): UndoSessionStacks {
    try {
        if (serialized) {
            const parsed: unknown = JSON.parse(serialized);
            if (isRecord(parsed) && Array.isArray(parsed.past) && Array.isArray(parsed.future)) {
                return {
                    past: sanitizeReachableEntries(parsed.past, false),
                    future: sanitizeReachableEntries(parsed.future, true),
                    // A mirror with no recorded identity predates identity tagging or
                    // never had one; the caller treats it as belonging to no project.
                    projectId: readStoredProjectId(parsed),
                    witness: readStoredWitness(parsed),
                };
            }
        }
    } catch {
        /* unreadable or unparseable: there is nothing this build can trust */
    }
    return { past: [], future: [], projectId: undefined, witness: undefined };
}

/** Keep boot history opaque until its project and document witness authenticate it. */
export function captureSessionMirror(actionContracts: Iterable<SessionActionContract>): {
    readonly projectId: string | undefined;
    readonly witness: string | undefined;
    readonly hydrate: () => UndoSessionStacks;
} {
    sessionActionContracts = new Map([...actionContracts].map((contract) => [contract.actionType, contract] as const));
    let serialized: string | null = null;
    let projectId: string | undefined;
    let witness: string | undefined;
    try {
        serialized = undoSessionStorage.get();
        const parsed: unknown = serialized === null ? null : JSON.parse(serialized);
        if (isRecord(parsed)) {
            projectId = readStoredProjectId(parsed);
            witness = readStoredWitness(parsed);
        }
    } catch {
        // Unreadable identity cannot authenticate history.
    }
    return { projectId, witness, hydrate: () => readStoredStacks(serialized) };
}

function serializeSessionStacks(stacks: PersistableUndoStacks, limit: number): string {
    // `past` is stored oldest-first (nearest the present at the tail); `future`
    // is stored nearest-first. Walking each with `reachableRunFromPresent`
    // stops at the first entry with no serializable form (e.g. a `kind:
    // 'callback'` entry — a clip drag, slip, split, or import — which never
    // serializes), so an unserializable entry buried in the middle of a stack
    // strands everything behind it. A contiguous group is retained as one
    // reachable unit or omitted whole, including when it crosses the limit.
    const persistablePast = reachableRunFromPresent(stacks.past, false, serializeSessionActionEntry, limit);
    const persistableFuture = reachableRunFromPresent(stacks.future, true, serializeSessionActionEntry, limit);
    // Trim from the end furthest from the present, so a truncated mirror keeps
    // the entries the next session reaches first: the newest of `past`, the
    // nearest of `future`. `JSON.stringify` also omits an `undefined` projectId
    // and witness, so an untagged write round-trips to "no known owner".
    return JSON.stringify({
        past: persistablePast,
        future: persistableFuture,
        projectId: stacks.projectId,
        witness: stacks.witness,
    });
}

function trySetSessionMirror(stacks: PersistableUndoStacks, limit: number): boolean {
    try {
        undoSessionStorage.set(serializeSessionStacks(stacks, limit));
        return true;
    } catch {
        return false;
    }
}

function discardSessionMirror(): void {
    try {
        undoSessionStorage.remove();
    } catch {
        /* storage is unreachable, so hydration will not read one either */
    }
}

/**
 * Mirrors the live stacks, observing the write. `setItem` throws before it
 * mutates, so a refused write leaves the previous, smaller mirror intact —
 * serving that after a reload would replay an inverse over edits made since.
 * A refusal therefore shrinks the mirror until one fits, and removes it
 * outright when none does. Every entry a surviving mirror holds is from this
 * state; an absent mirror hydrates to nothing.
 *
 * Only the failing path re-serializes: a mirror that fits is written once.
 */
export function writeSessionMirror(stacks: PersistableUndoStacks): void {
    let limit = MAX_UNDO_PERSIST;
    while (limit > 0) {
        if (trySetSessionMirror(stacks, limit)) {
            return;
        }
        limit = Math.floor(limit / 2);
    }
    discardSessionMirror();
}
