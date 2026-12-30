import { type AppAction, type ExecuteOptions, type ForwardOrigin } from '#/utils/handlerContract';

import { isActionEntry } from '../models/UndoEntry';
import { undoEntryStoresCommandIdByActionType } from '../models/UndoEntryCommandIdPolicy';
import { registerActionReplayCapability, revokeActionReplayCapability } from '../stores/actionReplayCapabilities';
import { undoStore } from '../stores/undoStore';

import { type ActionHistoryMetadata } from './actionHistoryMetadataPort';
import { commitUndoEntry } from './commitUndoEntry';
import { createUndoEntry } from './createUndoEntry';

/**
 * The singular `*Id` fields a payload names its target by. Same-type actions
 * share one payload schema, so the ids present decide the comparison; a value
 * that is not a primitive id (arrays, nested snapshots) names no direct target.
 */
function coalesceTargetIds(action: AppAction): Map<string, string | number> {
    const payload: Record<string, unknown> = action.payload ?? {};
    const targets = new Map<string, string | number>();
    for (const [field, value] of Object.entries(payload)) {
        if (!field.endsWith('Id')) {
            continue;
        }
        if (typeof value === 'string' || typeof value === 'number') {
            targets.set(field, value);
        }
    }
    return targets;
}

/**
 * Whether a coalescing action may merge into the previous entry's action.
 *
 * Matching the action type alone let a double-click reset on one track join an
 * older, unrelated fader move on another (#4616): the reset adopted that
 * entry's group and one Undo reverted both. The ids must name the same target,
 * and an id field only one side carries refuses the merge. A payload with no
 * id field targets a singleton (the master fader) and stays type-only.
 */
function coalesceTargetsMatch(previous: AppAction, next: AppAction): boolean {
    if (previous.type !== next.type) {
        return false;
    }
    const previousTargets = coalesceTargetIds(previous);
    const nextTargets = coalesceTargetIds(next);
    if (previousTargets.size !== nextTargets.size) {
        return false;
    }
    for (const [field, value] of previousTargets) {
        if (nextTargets.get(field) !== value) {
            return false;
        }
    }
    return true;
}

type PublishSessionReplayAuthorityInput = {
    readonly commandId: string;
    readonly evictedEntryIds: readonly string[];
    readonly historyMetadata: ActionHistoryMetadata | null;
    readonly inverseAction: AppAction | null;
};

/** Revokes replay authority for evicted history entries and registers this command's replay capability. */
function publishSessionReplayAuthority({
    commandId,
    evictedEntryIds,
    historyMetadata,
    inverseAction,
}: PublishSessionReplayAuthorityInput): void {
    if (!historyMetadata) {
        return;
    }
    for (const evictedEntryId of evictedEntryIds) {
        revokeActionReplayCapability(evictedEntryId);
    }
    if (inverseAction) {
        registerActionReplayCapability({
            entryId: commandId,
            inverseAction,
            metadata: historyMetadata,
        });
    }
}

type ResolveUndoGroupInput = {
    readonly action: AppAction;
    readonly entry: ReturnType<typeof createUndoEntry>;
    readonly coalesceWithPrevious: boolean | undefined;
    readonly historyGroupId: string | undefined;
    readonly historyGroupLabel: string | undefined;
};

/** Assigns group metadata to a new undo entry by coalescing into the previous entry or applying the command group. */
function resolveUndoGroup({
    action,
    entry,
    coalesceWithPrevious,
    historyGroupId,
    historyGroupLabel,
}: ResolveUndoGroupInput): void {
    const previousEntry = undoStore.value?.past.at(-1);
    const shouldCoalesce =
        coalesceWithPrevious === true &&
        previousEntry !== undefined &&
        isActionEntry(previousEntry) &&
        coalesceTargetsMatch(previousEntry.action, action);
    if (shouldCoalesce) {
        const groupId = previousEntry.groupId ?? `group-${crypto.randomUUID().slice(0, 8)}`;
        previousEntry.groupId = groupId;
        entry.groupId = groupId;
        if (previousEntry.groupLabel) {
            entry.groupLabel = previousEntry.groupLabel;
        }
        return;
    }
    if (historyGroupId) {
        entry.groupId = historyGroupId;
        entry.groupLabel = historyGroupLabel;
    }
}

export type PublishCommittedUndoInput = {
    readonly action: AppAction;
    readonly commandId: string;
    readonly evictedEntryIds: readonly string[];
    readonly historyMetadata: ActionHistoryMetadata | null;
    readonly undoResult: {
        readonly label: string;
        readonly inverseAction?: AppAction | null;
        readonly redoAction?: AppAction;
    } | null;
    readonly historyGroupId: string | undefined;
    readonly historyGroupLabel: string | undefined;
    readonly forwardOrigin?: ForwardOrigin;
    readonly options: ExecuteOptions | undefined;
};

/** Publishes session replay authority and the undo entry after durable commit settlement succeeds. */
export function publishCommittedUndo({
    action,
    commandId,
    evictedEntryIds,
    historyMetadata,
    undoResult,
    historyGroupId,
    historyGroupLabel,
    forwardOrigin,
    options,
}: PublishCommittedUndoInput): void {
    if (options?.skipUndo) {
        return;
    }

    const inverseAction = undoResult?.inverseAction ?? null;
    publishSessionReplayAuthority({
        commandId,
        evictedEntryIds,
        historyMetadata,
        inverseAction,
    });

    if (!undoResult) {
        return;
    }

    let entryCommandId: string | undefined;
    if (undoEntryStoresCommandIdByActionType[action.type]) {
        entryCommandId = commandId;
    }
    const entry = createUndoEntry(
        undoResult.label,
        action,
        inverseAction,
        options?.source ?? 'manual',
        undoResult.redoAction,
        entryCommandId
    );
    if (forwardOrigin !== undefined) {
        entry.forwardOrigin = forwardOrigin;
    }
    resolveUndoGroup({
        action,
        entry,
        coalesceWithPrevious: options?.coalesceWithPrevious,
        historyGroupId,
        historyGroupLabel,
    });
    commitUndoEntry(entry);
}
