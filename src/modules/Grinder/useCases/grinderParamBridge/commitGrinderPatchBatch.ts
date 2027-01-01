import { clampDeviceParameterValue, getValueWhenDeviceParameterIsAbsent } from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';
import { executeUserAppActionBatch } from '#/modules/Command/useCases';
import { GRINDER_NEURAL_CUSTOM_PARAM_PREFIX, GRINDER_NEURAL_MODEL_SLOT_KEY } from '#/utils/grinderNeuralParameterLaw';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type GrinderPatch, migrateGrinderPatch } from '../../models/GrinderPatch';
import { grinderNeuralHydration } from '../grinderNeuralHydrationState';

import { encodeGrinderPatchCommands } from './encodeGrinderPatchCommands';
import { type GrinderCommitOrigin, prepareGrinderCommit } from './grinderCommitOrigin';
import { paramBatcher } from './helpers';

type BatchSetDeviceParameterAction = Extract<
    Parameters<typeof executeUserAppActionBatch>[0][number],
    { type: 'setDeviceParameter' }
>;

export type GrinderPatchBatchPlan = {
    entries?: ReadonlyArray<readonly [string, number]>;
    patch?: GrinderPatch;
    keepIfAbsent?: (paramId: string) => boolean;
    groupLabel: string;
    observePriorSlot?: number | null;
    onCommitted?: () => void;
};

type BatchWriteEntry = {
    paramId: string;
    value: number;
    present: boolean;
    expectedValue: number | undefined;
};

function dedupeEntries(entries: ReadonlyArray<readonly [string, number]>): Array<readonly [string, number]> {
    const byKey = new Map<string, number>();
    for (const [paramId, value] of entries) {
        if (Number.isFinite(value)) {
            byKey.set(paramId, value);
        }
    }
    return [...byKey.entries()];
}

function encodeNumericPatchEntries(patch: GrinderPatch): Array<readonly [string, number]> {
    const parameterCommands = encodeGrinderPatchCommands(migrateGrinderPatch(patch)).filter(
        (command): command is { kind: 'parameter'; key: string; value: number } => command.kind === 'parameter'
    );
    const hasEngineMode = parameterCommands.some((command) => command.key === 'engineMode');
    return parameterCommands
        .filter((command) => !(hasEngineMode && command.key === 'neuralEnabled'))
        .map((command) => [command.key, command.value] as const);
}

function readObservedBuiltinSlot(saved: Readonly<Record<string, number>>): number | null {
    const raw = saved[GRINDER_NEURAL_MODEL_SLOT_KEY];
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : null;
}

function planBatchWrites(
    saved: Record<string, number>,
    entries: ReadonlyArray<readonly [string, number]>,
    keepIfAbsent?: (paramId: string) => boolean
): BatchWriteEntry[] {
    const planned: BatchWriteEntry[] = [];
    for (const [paramId, rawValue] of dedupeEntries(entries)) {
        const value = clampDeviceParameterValue({
            deviceType: DEVICE_TYPE_IDS.grinder,
            paramId,
            value: rawValue,
        });
        const present = Object.hasOwn(saved, paramId);
        if (present) {
            if (Object.is(saved[paramId], value)) {
                continue;
            }
            planned.push({ paramId, value, present: true, expectedValue: saved[paramId] });
            continue;
        }
        if (!keepIfAbsent?.(paramId)) {
            const absentDefault = getValueWhenDeviceParameterIsAbsent({
                deviceType: DEVICE_TYPE_IDS.grinder,
                paramId,
                savedValues: saved,
            });
            if (absentDefault !== undefined && Object.is(absentDefault, value)) {
                continue;
            }
        }
        planned.push({ paramId, value, present: false, expectedValue: undefined });
    }
    return planned;
}

function buildBatchActions(
    origin: GrinderCommitOrigin,
    writes: readonly BatchWriteEntry[]
): BatchSetDeviceParameterAction[] {
    return writes.map((write) => {
        const payload: BatchSetDeviceParameterAction['payload'] = {
            deviceId: origin.deviceId,
            paramId: write.paramId,
            value: write.value,
            expectedTrackId: origin.trackId,
            expectedDeviceType: DEVICE_TYPE_IDS.grinder,
            expectedDeviceIds: origin.deviceIds,
            expectedTrackFrozen: origin.frozen,
            expectedValuePresent: write.present,
            automationRecordingPolicy: 'suppressed',
        };
        if (write.present) {
            payload.expectedValue = write.expectedValue;
        }
        return { type: 'setDeviceParameter', payload };
    });
}

function cancelQueuedBatchKeys(deviceId: string, writes: readonly BatchWriteEntry[]): void {
    for (const write of writes) {
        paramBatcher.cancel(`${deviceId}:${write.paramId}`);
        if (write.paramId === 'engineMode') {
            paramBatcher.cancel(`${deviceId}:neuralEnabled`);
        }
    }
}

async function executePatchBatch(input: {
    origin: GrinderCommitOrigin;
    matchesCurrent: () => unknown;
    writes: readonly BatchWriteEntry[];
    groupLabel: string;
    observePriorSlot?: number | null;
    onCommitted?: () => void;
}): Promise<void> {
    const { origin, matchesCurrent, writes, groupLabel, observePriorSlot, onCommitted } = input;
    if (writes.length === 0) {
        return;
    }

    cancelQueuedBatchKeys(origin.deviceId, writes);
    if (observePriorSlot !== undefined) {
        grinderNeuralHydration.observeBuiltinSlot(origin.deviceId, observePriorSlot);
    }

    const actions = buildBatchActions(origin, writes);
    const runtimeOwner = Symbol('grinder batch runtime write');
    const authorities = new Map<string, ReturnType<typeof captureDeviceParameterRuntimeWriteAuthority>>();
    for (const write of writes) {
        if (!authorities.has(write.paramId)) {
            authorities.set(
                write.paramId,
                captureDeviceParameterRuntimeWriteAuthority(
                    origin.trackId,
                    origin.deviceId,
                    write.paramId,
                    runtimeOwner
                )
            );
        }
    }

    function canCommit(): boolean {
        return matchesCurrent() !== undefined && [...authorities.values()].every((authority) => authority.canCommit());
    }

    try {
        await executeUserAppActionBatch(actions, {
            source: 'manual',
            groupId: crypto.randomUUID(),
            groupLabel,
            shouldExecute: canCommit,
            deviceParameterRuntimeAuthority: (action) => {
                if (action.type !== 'setDeviceParameter') {
                    return undefined;
                }
                const paramId = action.payload.paramId;
                return {
                    trackId: origin.trackId,
                    deviceId: origin.deviceId,
                    paramId,
                    owner: runtimeOwner,
                    isCurrent: () =>
                        matchesCurrent() !== undefined && (authorities.get(paramId)?.canCommit() ?? false),
                };
            },
            onCommitted: () => {
                if (matchesCurrent() === undefined) {
                    return;
                }
                onCommitted?.();
            },
        });
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : 'Grinder parameter update failed', 'error');
    } finally {
        for (const authority of authorities.values()) {
            authority.release();
        }
    }
}

function defaultKeepIfAbsent(patch: GrinderPatch | undefined): ((paramId: string) => boolean) | undefined {
    if (!patch) {
        return undefined;
    }
    const imported = patch.neuralModelSource === 'imported';
    return (paramId: string) =>
        imported ? paramId.startsWith(GRINDER_NEURAL_CUSTOM_PARAM_PREFIX) : paramId === GRINDER_NEURAL_MODEL_SLOT_KEY;
}

function resolveObservePriorSlot(
    plan: GrinderPatchBatchPlan,
    saved: Readonly<Record<string, number>>
): number | null | undefined {
    if (plan.observePriorSlot !== undefined) {
        return plan.observePriorSlot;
    }
    if (plan.patch && plan.patch.neuralModelSource !== 'imported') {
        return readObservedBuiltinSlot(saved);
    }
    return undefined;
}

export function commitGrinderPatchBatch(
    deviceId: string,
    buildPlan: (saved: Record<string, number>) => GrinderPatchBatchPlan | null
): Promise<void> {
    const context = prepareGrinderCommit(deviceId);
    if (!context) {
        return Promise.resolve();
    }

    function resolveWrites(saved: Record<string, number>) {
        const plan = buildPlan(saved);
        if (!plan) {
            return null;
        }
        const entries = plan.patch ? encodeNumericPatchEntries(plan.patch) : (plan.entries ?? []);
        const keepIfAbsent = plan.keepIfAbsent ?? defaultKeepIfAbsent(plan.patch);
        const writes = planBatchWrites(saved, entries, keepIfAbsent);
        if (writes.length === 0) {
            return null;
        }
        return {
            writes,
            groupLabel: plan.groupLabel,
            observePriorSlot: resolveObservePriorSlot(plan, saved),
            onCommitted: plan.onCommitted,
        };
    }

    let initialResolved: ReturnType<typeof resolveWrites> = null;
    if (!context.hasPending()) {
        initialResolved = resolveWrites(context.device.parameterValues);
        if (!initialResolved) {
            return Promise.resolve();
        }
        cancelQueuedBatchKeys(deviceId, initialResolved.writes);
    }

    return context.runSerialized(async (hadPending) => {
        let resolved = initialResolved;
        if (hadPending) {
            const currentDevice = context.matchesCurrent();
            if (!currentDevice) {
                return;
            }
            resolved = resolveWrites(currentDevice.parameterValues);
        }
        if (!resolved) {
            return;
        }
        await executePatchBatch({ origin: context.origin, matchesCurrent: context.matchesCurrent, ...resolved });
    });
}
