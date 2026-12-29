import { type PreparedHandle } from './preparedHandle';
import { reverseTimeOperationOwnerPlan } from './reverseTimeOperationOwnerPlan';
import { type TimeOperationDependencies } from './timeOperationDependencies';

function prepareChangedOwner(
    plan: Record<string, unknown>,
    prepare: (plan: unknown) => ReturnType<TimeOperationDependencies['prepareAutomationTimeStateRestore']>
): ReturnType<TimeOperationDependencies['prepareAutomationTimeStateRestore']> | null {
    try {
        const preparation = prepare(plan);
        if (preparation.status !== 'ready' || !preparation.hasChanges) {
            return null;
        }
        return preparation;
    } catch {
        return null;
    }
}

function recoverOwnerAfterFailedApply(input: {
    name: string;
    plan: Record<string, unknown>;
    prepare: (plan: unknown) => ReturnType<TimeOperationDependencies['prepareAutomationTimeStateRestore']>;
}): unknown[] {
    const expectedStatePreparation = prepareChangedOwner(input.plan, input.prepare);
    if (expectedStatePreparation) {
        return [];
    }

    const reversedPlan = reverseTimeOperationOwnerPlan(input.plan);
    if (!reversedPlan) {
        return [new Error(`${input.name} recovery could not reverse its state plan`)];
    }
    const recovery = prepareChangedOwner(reversedPlan, input.prepare);
    if (!recovery) {
        return [new Error(`${input.name} publication left an unexpected state`)];
    }

    let recoveryFailure: unknown = null;
    try {
        if (!recovery.apply()) {
            recoveryFailure = new Error(`${input.name} recovery publication returned false`);
        }
    } catch (error) {
        recoveryFailure = error;
    }

    const restoredStatePreparation = prepareChangedOwner(input.plan, input.prepare);
    if (restoredStatePreparation) {
        return [];
    }
    if (recoveryFailure === null) {
        return [new Error(`${input.name} recovery did not restore its captured state`)];
    }
    return [recoveryFailure, new Error(`${input.name} recovery did not restore its captured state`)];
}

function toNamedHandle(
    name: string,
    plan: Record<string, unknown>,
    prepare: (plan: unknown) => ReturnType<TimeOperationDependencies['prepareAutomationTimeStateRestore']>,
    preparation: ReturnType<TimeOperationDependencies['prepareAutomationTimeStateRestore']>
): PreparedHandle {
    return {
        name,
        hasChanges: preparation.hasChanges,
        apply: preparation.apply,
        revert: preparation.revert,
        recoverAfterFailedApply: () => recoverOwnerAfterFailedApply({ name, plan, prepare }),
    };
}

export function prepareTimeOperationOwner(
    name: string,
    plan: Record<string, unknown> | null,
    prepare: (plan: unknown) => ReturnType<TimeOperationDependencies['prepareAutomationTimeStateRestore']>
): PreparedHandle | null | false {
    if (plan === null) {
        return null;
    }

    const preparation = prepare(plan);
    if (preparation.status !== 'ready' || !preparation.hasChanges) {
        return false;
    }
    return toNamedHandle(name, plan, prepare, preparation);
}
