import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationLane, type AutomationPoint } from '../../models/Automation';
import { automationStore, is_exact_automation_lane, type AutomationStoreState } from '../../stores/automationStore';

import { mapAutomationWritePassCompTime } from './mapAutomationWritePassCompTime';

type InsertAutomationTimeOperation = {
    type: 'insert';
    atBeat: number;
    durationBeats: number;
};

type DeleteAutomationTimeOperation = {
    type: 'delete';
    startBeat: number;
    endBeat: number;
};

type AutomationTimeOperation = InsertAutomationTimeOperation | DeleteAutomationTimeOperation;

type AutomationOwnerSnapshot = {
    trackId: string;
    eligible: boolean;
    clipIds: readonly string[];
};

type PrepareAutomationTimeOperationInput = {
    operation: AutomationTimeOperation;
    owners: readonly AutomationOwnerSnapshot[];
    /**
     * Clip ids the caller's own transaction retires — either deleted outright or
     * re-identified. Their clip-scoped lanes are dropped in the same transaction
     * so the shifted store never keeps a lane pointing at a clip id that no
     * longer exists; such a lane makes every later preparation reject.
     */
    removedClipIds?: readonly string[];
    /**
     * Clip ids whose surviving clip-scoped lanes must keep their existing
     * point beats instead of being shifted by this operation — used when the
     * caller splits a straddling clip in the same commit and keeps the source
     * lane on the left fragment while adding a shifted copy for the right
     * fragment.
     */
    preservedClipIds?: readonly string[];
    /**
     * Clip ids the caller's own transaction re-keys: the clip survives the edit
     * under a new id. Its clip-scoped lanes move with it — destroying them would
     * lose deterministic automation the user never asked to delete.
     */
    clipIdMigrations?: readonly { sourceClipId: string; targetClipId: string }[];
    /**
     * Fully-formed clip-scoped lanes the caller's own transaction ADDS for clips
     * it mints in the same commit — a split's right fragment inheriting the
     * source's lane, clamped to the fragment's window. Spliced into the prepared
     * state verbatim, so the inverse plan restores the store without them
     * exactly as it does for every lane this preparation retires or re-keys.
     */
    clipLaneCopies?: readonly AutomationLane[];
};

type IndexedAutomationOwner = {
    eligible: boolean;
    clipIds: ReadonlySet<string>;
};

type PreparedPoints = { status: 'invalid' } | { status: 'valid'; hasChanges: boolean; points: AutomationPoint[] };

type PreparationStatus = 'ready' | 'rejected';

type PreparedAutomationState = {
    status: PreparationStatus;
    hasChanges: boolean;
    nextState: AutomationStoreState | null;
};

type AutomationTimeStateRestorePlan = {
    version: 1;
    expected: AutomationStoreState;
    replacement: AutomationStoreState;
};

type TransactionPhase = 'prepared' | 'applied' | 'closed';

function isFiniteNonNegative(value: number): boolean {
    return Number.isFinite(value) && value >= 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null) {
        return false;
    }

    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function validateInsertOperation(operation: Record<string, unknown>): InsertAutomationTimeOperation | null {
    const atBeat = operation.atBeat;
    const durationBeats = operation.durationBeats;
    if (typeof atBeat !== 'number' || !isFiniteNonNegative(atBeat)) {
        return null;
    }
    if (typeof durationBeats !== 'number' || !Number.isFinite(durationBeats) || durationBeats <= 0) {
        return null;
    }
    return { type: 'insert', atBeat, durationBeats };
}

function validateDeleteOperation(operation: Record<string, unknown>): DeleteAutomationTimeOperation | null {
    const startBeat = operation.startBeat;
    const endBeat = operation.endBeat;
    if (typeof startBeat !== 'number' || !isFiniteNonNegative(startBeat)) {
        return null;
    }
    if (typeof endBeat !== 'number' || !Number.isFinite(endBeat) || endBeat <= startBeat) {
        return null;
    }
    return { type: 'delete', startBeat, endBeat };
}

function validateOperation(operation: unknown): AutomationTimeOperation | null {
    if (!isPlainObject(operation)) {
        return null;
    }
    if (operation.type === 'insert') {
        return validateInsertOperation(operation);
    }
    if (operation.type === 'delete') {
        return validateDeleteOperation(operation);
    }

    return null;
}

function isNonEmptyId(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function createOwnerIndex(owners: unknown): ReadonlyMap<string, IndexedAutomationOwner> | null {
    if (!Array.isArray(owners)) {
        return null;
    }

    const ownersByTrackId = new Map<string, IndexedAutomationOwner>();
    const clipOwnerById = new Map<string, string>();

    for (const owner of owners) {
        if (!isPlainObject(owner)) {
            return null;
        }

        const runtimeTrackId = owner.trackId;
        const runtimeEligible = owner.eligible;
        const runtimeClipIds = owner.clipIds;
        if (!isNonEmptyId(runtimeTrackId) || ownersByTrackId.has(runtimeTrackId)) {
            return null;
        }
        if (typeof runtimeEligible !== 'boolean' || !Array.isArray(runtimeClipIds)) {
            return null;
        }

        const clipIds = new Set<string>();
        for (const clipId of runtimeClipIds) {
            if (!isNonEmptyId(clipId) || clipIds.has(clipId) || clipOwnerById.has(clipId)) {
                return null;
            }
            clipIds.add(clipId);
            clipOwnerById.set(clipId, runtimeTrackId);
        }

        ownersByTrackId.set(runtimeTrackId, {
            eligible: runtimeEligible,
            clipIds,
        });
    }

    return ownersByTrackId;
}

function createClipIdSet(value: unknown): ReadonlySet<string> | null {
    if (value === undefined) {
        return new Set<string>();
    }
    if (!Array.isArray(value)) {
        return null;
    }

    const clipIds = new Set<string>();
    for (const clipId of value) {
        if (typeof clipId !== 'string' || clipId.trim().length === 0) {
            return null;
        }
        clipIds.add(clipId);
    }
    return clipIds;
}

function hasPreservedClipIdConflict(
    preservedClipIds: ReadonlySet<string>,
    removedClipIds: ReadonlySet<string>,
    clipIdMigrations: ReadonlyMap<string, string>
): boolean {
    for (const clipId of preservedClipIds) {
        if (removedClipIds.has(clipId) || clipIdMigrations.has(clipId)) {
            return true;
        }
    }
    for (const targetClipId of clipIdMigrations.values()) {
        if (preservedClipIds.has(targetClipId)) {
            return true;
        }
    }
    return false;
}

function createClipIdMigrationMap(
    value: unknown,
    removedClipIds: ReadonlySet<string>
): ReadonlyMap<string, string> | null {
    if (value === undefined) {
        return new Map<string, string>();
    }
    if (!Array.isArray(value)) {
        return null;
    }

    const migrations = new Map<string, string>();
    const targets = new Set<string>();
    for (const migration of value) {
        if (!isPlainObject(migration)) {
            return null;
        }
        const sourceClipId = migration.sourceClipId;
        const targetClipId = migration.targetClipId;
        if (!isNonEmptyId(sourceClipId)) {
            return null;
        }
        if (!isNonEmptyId(targetClipId)) {
            return null;
        }
        // A clip id cannot both go away and survive, a source cannot re-key
        // twice, and two sources cannot collapse onto one target.
        if (removedClipIds.has(sourceClipId) || removedClipIds.has(targetClipId)) {
            return null;
        }
        if (migrations.has(sourceClipId) || targets.has(targetClipId) || sourceClipId === targetClipId) {
            return null;
        }
        migrations.set(sourceClipId, targetClipId);
        targets.add(targetClipId);
    }
    return migrations;
}

function validateInput(input: unknown): {
    operation: AutomationTimeOperation;
    ownersByTrackId: ReadonlyMap<string, IndexedAutomationOwner>;
    removedClipIds: ReadonlySet<string>;
    preservedClipIds: ReadonlySet<string>;
    clipIdMigrations: ReadonlyMap<string, string>;
} | null {
    if (!isPlainObject(input)) {
        return null;
    }

    const operation = validateOperation(input.operation);
    if (!operation) {
        return null;
    }

    const ownersByTrackId = createOwnerIndex(input.owners);
    if (!ownersByTrackId) {
        return null;
    }

    const removedClipIds = createClipIdSet(input.removedClipIds);
    if (!removedClipIds) {
        return null;
    }

    const clipIdMigrations = createClipIdMigrationMap(input.clipIdMigrations, removedClipIds);
    if (!clipIdMigrations) {
        return null;
    }

    const preservedClipIds = createClipIdSet(input.preservedClipIds);
    if (!preservedClipIds || hasPreservedClipIdConflict(preservedClipIds, removedClipIds, clipIdMigrations)) {
        return null;
    }

    return {
        operation,
        ownersByTrackId,
        removedClipIds,
        preservedClipIds,
        clipIdMigrations,
    };
}

function validateClipLaneCopies(
    value: readonly AutomationLane[] | undefined,
    removedClipIds: ReadonlySet<string>,
    ownersByTrackId: ReadonlyMap<string, IndexedAutomationOwner>,
    liveLaneIds: ReadonlySet<string>
): readonly AutomationLane[] | null {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        return null;
    }

    const copyIds = new Set<string>();
    const copies: AutomationLane[] = [];
    for (const candidate of value) {
        // The caller builds copies from live lanes, so the exactness check is
        // cheap; the identity checks are the ones a drifted caller can break.
        if (!is_exact_automation_lane(candidate) || candidate.clipId === undefined) {
            return null;
        }
        if (
            removedClipIds.has(candidate.clipId) ||
            !ownersByTrackId.has(candidate.trackId) ||
            liveLaneIds.has(candidate.id) ||
            copyIds.has(candidate.id)
        ) {
            return null;
        }
        copyIds.add(candidate.id);
        copies.push(candidate);
    }
    return copies;
}

function prepareInsertedPoints(
    points: readonly AutomationPoint[],
    operation: InsertAutomationTimeOperation
): PreparedPoints {
    let hasChanges = false;
    const nextPoints: AutomationPoint[] = [];

    for (const automationPoint of points) {
        if (automationPoint.beat < operation.atBeat) {
            nextPoints.push(automationPoint);
            continue;
        }

        const shiftedBeat = automationPoint.beat + operation.durationBeats;
        if (!isFiniteNonNegative(shiftedBeat)) {
            return { status: 'invalid' };
        }
        if (shiftedBeat === automationPoint.beat) {
            nextPoints.push(automationPoint);
            continue;
        }

        hasChanges = true;
        nextPoints.push({ ...automationPoint, beat: shiftedBeat });
    }

    return {
        status: 'valid',
        hasChanges,
        points: nextPoints,
    };
}

function prepareDeletedPoints(
    points: readonly AutomationPoint[],
    operation: DeleteAutomationTimeOperation
): PreparedPoints {
    const durationBeats = operation.endBeat - operation.startBeat;
    let hasChanges = false;
    const nextPoints: AutomationPoint[] = [];

    for (const automationPoint of points) {
        if (automationPoint.beat >= operation.startBeat && automationPoint.beat < operation.endBeat) {
            hasChanges = true;
            continue;
        }
        if (automationPoint.beat < operation.endBeat) {
            nextPoints.push(automationPoint);
            continue;
        }

        const shiftedBeat = automationPoint.beat - durationBeats;
        if (!isFiniteNonNegative(shiftedBeat)) {
            return { status: 'invalid' };
        }
        if (shiftedBeat === automationPoint.beat) {
            nextPoints.push(automationPoint);
            continue;
        }

        hasChanges = true;
        nextPoints.push({ ...automationPoint, beat: shiftedBeat });
    }

    return {
        status: 'valid',
        hasChanges,
        points: nextPoints,
    };
}

function prepareLanePoints(lane: AutomationLane, operation: AutomationTimeOperation): PreparedPoints {
    if (operation.type === 'insert') {
        return prepareInsertedPoints(lane.points, operation);
    }
    return prepareDeletedPoints(lane.points, operation);
}

type NextStateContext = {
    preparedState: AutomationStoreState | null;
    operation: AutomationTimeOperation;
    ownersByTrackId: ReadonlyMap<string, IndexedAutomationOwner>;
    removedClipIds: ReadonlySet<string>;
    preservedClipIds: ReadonlySet<string>;
    clipIdMigrations: ReadonlyMap<string, string>;
    clipLaneCopies: readonly AutomationLane[];
};

type SurvivingLaneResult =
    | { status: 'rejected' }
    | { status: 'removed' }
    | { status: 'unchanged'; lane: AutomationLane }
    | { status: 'updated'; lane: AutomationLane };

function resolveClipLaneTarget(
    clipId: string,
    owner: IndexedAutomationOwner,
    context: NextStateContext
): { status: 'removed' | 'rejected' | 'unchanged' } | { status: 'shift'; targetClipId: string | undefined } {
    if (context.removedClipIds.has(clipId)) {
        // The caller's transaction retires this clip id in the same commit.
        // Shifting the lane's points would leave it orphaned and reject
        // every later time operation, so the lane goes with the clip.
        return { status: 'removed' };
    }
    if (!owner.clipIds.has(clipId)) {
        return { status: 'rejected' };
    }
    const targetClipId = context.clipIdMigrations.get(clipId);
    if (!owner.eligible) {
        // Only a track whose clips the caller rewrites can re-key one.
        return targetClipId === undefined ? { status: 'unchanged' } : { status: 'rejected' };
    }
    if (context.preservedClipIds.has(clipId)) {
        return { status: 'unchanged' };
    }
    return { status: 'shift', targetClipId };
}

function prepareLaneComp(lane: AutomationLane, operation: AutomationTimeOperation) {
    if (lane.writePassComp === undefined) {
        return undefined;
    }
    return mapAutomationWritePassCompTime(lane.writePassComp, operation);
}

function unchangedLane(
    pointsChanged: boolean,
    targetClipId: string | undefined,
    comp: AutomationLane['writePassComp'],
    lane: AutomationLane
): boolean {
    return !pointsChanged && targetClipId === undefined && valuesEqual(comp, lane.writePassComp);
}

function prepareSurvivingLane(lane: AutomationLane, context: NextStateContext): SurvivingLaneResult {
    const owner = context.ownersByTrackId.get(lane.trackId);
    if (!owner) {
        return { status: 'rejected' };
    }
    let targetClipId: string | undefined;
    if (lane.clipId !== undefined) {
        const resolved = resolveClipLaneTarget(lane.clipId, owner, context);
        if (resolved.status !== 'shift') {
            return resolved.status === 'unchanged' ? { status: 'unchanged', lane } : { status: resolved.status };
        }
        targetClipId = resolved.targetClipId;
    } else if (!owner.eligible) {
        return { status: 'unchanged', lane };
    }

    const preparedPoints = prepareLanePoints(lane, context.operation);
    if (preparedPoints.status === 'invalid') {
        return { status: 'rejected' };
    }
    const comp = prepareLaneComp(lane, context.operation);
    if (comp === null) {
        return { status: 'rejected' };
    }
    if (unchangedLane(preparedPoints.hasChanges, targetClipId, comp, lane)) {
        return { status: 'unchanged', lane };
    }
    const nextLane: AutomationLane = {
        ...lane,
        points: preparedPoints.points,
    };
    if (comp !== undefined) {
        nextLane.writePassComp = comp;
    }
    if (targetClipId !== undefined) {
        // Assigned rather than spread so a track-wide lane never gains an
        // own `clipId` key holding `undefined`.
        nextLane.clipId = targetClipId;
    }
    return { status: 'updated', lane: nextLane };
}

function prepareNextState(context: NextStateContext): PreparedAutomationState {
    if (!context.preparedState) {
        return {
            status: 'rejected',
            hasChanges: false,
            nextState: context.preparedState,
        };
    }

    let hasChanges = false;
    const lanes: AutomationLane[] = [];
    for (const lane of context.preparedState.lanes) {
        const result = prepareSurvivingLane(lane, context);
        if (result.status === 'rejected') {
            return {
                status: 'rejected',
                hasChanges: false,
                nextState: context.preparedState,
            };
        }
        if (result.status === 'removed') {
            hasChanges = true;
            continue;
        }
        if (result.status === 'updated') {
            hasChanges = true;
        }
        lanes.push(result.lane);
    }

    if (context.clipLaneCopies.length > 0) {
        hasChanges = true;
        lanes.push(...context.clipLaneCopies);
    }

    if (!hasChanges) {
        return {
            status: 'ready',
            hasChanges: false,
            nextState: context.preparedState,
        };
    }

    return {
        status: 'ready',
        hasChanges: true,
        nextState: {
            ...context.preparedState,
            lanes,
        },
    };
}

function createInversePlan(
    expected: AutomationStoreState,
    replacement: AutomationStoreState
): AutomationTimeStateRestorePlan {
    return {
        version: 1,
        expected: structuredClone(expected),
        replacement: structuredClone(replacement),
    };
}

export function prepareAutomationTimeOperation(input: PrepareAutomationTimeOperationInput) {
    const preparedState = automationStore.value;
    const validatedInput = validateInput(input);
    let preparedOperation: PreparedAutomationState;
    if (!validatedInput) {
        preparedOperation = {
            status: 'rejected',
            hasChanges: false,
            nextState: preparedState,
        };
    } else {
        const liveLaneIds = new Set(preparedState?.lanes.map((lane) => lane.id) ?? []);
        const clipLaneCopies = validateClipLaneCopies(
            input.clipLaneCopies,
            validatedInput.removedClipIds,
            validatedInput.ownersByTrackId,
            liveLaneIds
        );
        preparedOperation =
            clipLaneCopies === null
                ? {
                      status: 'rejected',
                      hasChanges: false,
                      nextState: preparedState,
                  }
                : prepareNextState({
                      preparedState,
                      operation: validatedInput.operation,
                      ownersByTrackId: validatedInput.ownersByTrackId,
                      removedClipIds: validatedInput.removedClipIds,
                      preservedClipIds: validatedInput.preservedClipIds,
                      clipIdMigrations: validatedInput.clipIdMigrations,
                      clipLaneCopies,
                  });
    }
    let inversePlan: AutomationTimeStateRestorePlan | null = null;
    if (
        preparedOperation.status === 'ready' &&
        preparedOperation.hasChanges &&
        preparedState &&
        preparedOperation.nextState
    ) {
        inversePlan = createInversePlan(preparedOperation.nextState, preparedState);
    }
    let phase: TransactionPhase = 'closed';
    if (preparedOperation.hasChanges) {
        phase = 'prepared';
    }

    function apply(): boolean {
        if (phase !== 'prepared') {
            return false;
        }
        if (!preparedState || !preparedOperation.nextState) {
            phase = 'closed';
            return false;
        }
        if (automationStore.value !== preparedState) {
            phase = 'closed';
            return false;
        }

        phase = 'closed';
        automationStore.set(preparedOperation.nextState);
        if (automationStore.value !== preparedOperation.nextState) {
            return false;
        }

        phase = 'applied';
        return true;
    }

    function revert(): boolean {
        if (phase !== 'applied') {
            return false;
        }
        if (!preparedState || !preparedOperation.nextState) {
            phase = 'closed';
            return false;
        }
        if (automationStore.value !== preparedOperation.nextState) {
            phase = 'closed';
            return false;
        }

        phase = 'closed';
        automationStore.set(preparedState);
        return automationStore.value === preparedState;
    }

    return {
        status: preparedOperation.status,
        hasChanges: preparedOperation.hasChanges,
        inversePlan,
        apply,
        revert,
    };
}
