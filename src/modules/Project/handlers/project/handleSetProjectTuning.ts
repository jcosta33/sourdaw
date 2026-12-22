import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { areProjectTuningsEqual, cloneProjectTuning, isValidProjectTuning } from '../../models/ScalaTuning';
import { projectStore } from '../../stores/projectStore';
import { markDirty } from '../../useCases/projectPersistence/saveProject/markDirty';

const TUNING_KEYS = ['name', 'frequencies'] as const;

function hasExactTuningKeys(value: unknown): boolean {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const keys = Object.keys(value);
    return keys.length === TUNING_KEYS.length && TUNING_KEYS.every((key) => Object.hasOwn(value, key));
}

function isValidTuningAction(action: AppAction | undefined): boolean {
    if (action?.type !== 'setProjectTuning') {
        return false;
    }
    const tuning: unknown = action.payload?.tuning;
    return hasExactTuningKeys(tuning) && isValidProjectTuning(tuning);
}

export const handleSetProjectTuning = createHandler<'setProjectTuning'>({
    isNoop: (action) => {
        const project = projectStore.value;
        if (!project || !isValidProjectTuning(action.payload.tuning)) {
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
                payload: { tuning: cloneProjectTuning(project.tuning) },
            },
            redoAction: {
                type: 'setProjectTuning',
                payload: { tuning: cloneProjectTuning(tuning) },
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
        const nextTuning = cloneProjectTuning(action.payload.tuning);
        if (areProjectTuningsEqual(project.tuning, nextTuning)) {
            return { status: 'no-write' };
        }
        projectStore.set({ ...project, tuning: nextTuning });
        return { status: 'written', afterCommit: markDirty, afterAmbiguousCommit: markDirty };
    },
    validateSessionEntry: (entry) => {
        if (!isValidTuningAction(entry.action) || !isValidTuningAction(entry.inverseAction)) {
            return false;
        }
        if (entry.redoAction !== undefined && !isValidTuningAction(entry.redoAction)) {
            return false;
        }
        return true;
    },
    batchExecution: 'singleton',
    batchRestriction: 'domain-singleton',
    undoable: true,
});
