import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { areProjectTuningsEqual, cloneProjectTuning, isValidProjectTuning } from '../../models/ScalaTuning';
import { projectStore } from '../../stores/projectStore';
import { markDirty } from '../../useCases/projectPersistence/saveProject/markDirty';

type SetProjectTuningAction = Extract<AppAction, { type: 'setProjectTuning' }>;

const TUNING_KEYS = ['name', 'frequencies'] as const;
const PAYLOAD_KEYS = new Set<string>(['tuning', 'expectedTuning']);

function hasExactTuningKeys(value: unknown): boolean {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const keys = Object.keys(value);
    return keys.length === TUNING_KEYS.length && TUNING_KEYS.every((key) => Object.hasOwn(value, key));
}

function isValidExactTuning(value: unknown): boolean {
    return hasExactTuningKeys(value) && isValidProjectTuning(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidTuningAction(action: AppAction | null | undefined): action is SetProjectTuningAction {
    if (action?.type !== 'setProjectTuning') {
        return false;
    }
    const payload: unknown = action.payload;
    if (!isPlainRecord(payload) || !Object.keys(payload).every((key) => PAYLOAD_KEYS.has(key))) {
        return false;
    }
    if (!isValidExactTuning(payload.tuning)) {
        return false;
    }
    return !Object.hasOwn(payload, 'expectedTuning') || isValidExactTuning(payload.expectedTuning);
}

export const handleSetProjectTuning = createHandler<'setProjectTuning'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedTuning !== undefined && isValidProjectTuning(action.payload.expectedTuning),
    isNoop: (action) => {
        const project = projectStore.value;
        if (!project || !isValidProjectTuning(action.payload.tuning)) {
            return false;
        }
        const { expectedTuning } = action.payload;
        if (
            expectedTuning !== undefined &&
            (!isValidProjectTuning(expectedTuning) || !areProjectTuningsEqual(project.tuning, expectedTuning))
        ) {
            return false;
        }
        return areProjectTuningsEqual(project.tuning, action.payload.tuning);
    },
    describe: (action) => {
        const project = projectStore.value;
        const tuning: unknown = action.payload.tuning;
        if (!isValidProjectTuning(tuning)) {
            return { label: 'Set project tuning' };
        }
        const label = `Import Scala tuning: ${tuning.name}`;
        if (!project?.tuning || !isValidProjectTuning(project.tuning)) {
            return { label };
        }
        return {
            label,
            inverseAction: {
                type: 'setProjectTuning',
                payload: {
                    tuning: cloneProjectTuning(project.tuning),
                    expectedTuning: cloneProjectTuning(tuning),
                },
            },
            redoAction: {
                type: 'setProjectTuning',
                payload: {
                    tuning: cloneProjectTuning(tuning),
                    expectedTuning: cloneProjectTuning(project.tuning),
                },
            },
        };
    },
    execute: (action) => {
        const project = projectStore.value;
        if (!project) {
            return { status: 'conflict', reason: 'No active project is open.' };
        }
        if (!isValidProjectTuning(action.payload.tuning)) {
            return { status: 'conflict', reason: 'Invalid Scala tuning table.' };
        }
        const { expectedTuning } = action.payload;
        if (expectedTuning !== undefined) {
            if (!isValidProjectTuning(expectedTuning)) {
                return { status: 'conflict', reason: 'Invalid Scala tuning table.' };
            }
            if (!areProjectTuningsEqual(project.tuning, expectedTuning)) {
                return { status: 'conflict' };
            }
        }
        const nextTuning = cloneProjectTuning(action.payload.tuning);
        if (areProjectTuningsEqual(project.tuning, nextTuning)) {
            return { status: 'no-write' };
        }
        projectStore.set({ ...project, tuning: nextTuning });
        return { status: 'written', afterCommit: markDirty, afterAmbiguousCommit: markDirty };
    },
    validateSessionEntry: (entry) => {
        if (
            !isValidTuningAction(entry.action) ||
            !isValidTuningAction(entry.inverseAction) ||
            !isValidTuningAction(entry.redoAction)
        ) {
            return false;
        }
        if (!areProjectTuningsEqual(entry.redoAction.payload.tuning, entry.action.payload.tuning)) {
            return false;
        }
        const actionExpected = entry.action.payload.expectedTuning;
        const inverseExpected = entry.inverseAction.payload.expectedTuning;
        const redoExpected = entry.redoAction.payload.expectedTuning;
        if (inverseExpected === undefined && redoExpected === undefined) {
            return actionExpected === undefined;
        }
        if (inverseExpected === undefined || redoExpected === undefined) {
            return false;
        }
        if (
            actionExpected !== undefined &&
            !areProjectTuningsEqual(actionExpected, entry.inverseAction.payload.tuning)
        ) {
            return false;
        }
        return (
            areProjectTuningsEqual(inverseExpected, entry.action.payload.tuning) &&
            areProjectTuningsEqual(redoExpected, entry.inverseAction.payload.tuning)
        );
    },
    batchExecution: 'singleton',
    undoable: true,
});
