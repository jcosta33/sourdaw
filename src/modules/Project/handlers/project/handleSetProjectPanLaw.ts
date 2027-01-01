import { setPanLawValue } from '#/modules/AudioEngine/useCases';
import { isPanLawDb, type PanLawDb } from '#/utils/audioLevelLaw';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { projectStore } from '../../stores/projectStore';
import { markDirty } from '../../useCases/projectPersistence/saveProject/markDirty';

type SetProjectPanLawAction = Extract<AppAction, { type: 'setProjectPanLaw' }>;

const PAYLOAD_KEYS = new Set<string>(['panLawDb', 'expectedPanLawDb']);

function normalizePanLawDb(value: PanLawDb): PanLawDb {
    return value === 0 ? 0 : value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidPanLawAction(action: AppAction | null | undefined): action is SetProjectPanLawAction {
    if (action?.type !== 'setProjectPanLaw') {
        return false;
    }
    const payload: unknown = action.payload;
    if (!isPlainRecord(payload) || !Object.keys(payload).every((key) => PAYLOAD_KEYS.has(key))) {
        return false;
    }
    if (!isPanLawDb(payload.panLawDb)) {
        return false;
    }
    return !Object.hasOwn(payload, 'expectedPanLawDb') || isPanLawDb(payload.expectedPanLawDb);
}

export const handleSetProjectPanLaw = createHandler<'setProjectPanLaw'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedPanLawDb !== undefined && isPanLawDb(action.payload.expectedPanLawDb),
    isNoop: (action) => {
        const project = projectStore.value;
        if (!project || !isPanLawDb(action.payload.panLawDb)) {
            return false;
        }
        const { expectedPanLawDb } = action.payload;
        if (
            expectedPanLawDb !== undefined &&
            (!isPanLawDb(expectedPanLawDb) || project.panLawDb !== normalizePanLawDb(expectedPanLawDb))
        ) {
            return false;
        }
        return project.panLawDb === normalizePanLawDb(action.payload.panLawDb);
    },
    describe: (action) => {
        const project = projectStore.value;
        const rawPanLawDb: unknown = action.payload.panLawDb;
        if (!isPanLawDb(rawPanLawDb)) {
            return { label: 'Set project pan law' };
        }
        const panLawDb = normalizePanLawDb(rawPanLawDb);
        const label = `Set project pan law: ${panLawDb} dB`;
        if (!project || !isPanLawDb(project.panLawDb)) {
            return { label };
        }
        const currentPanLawDb = normalizePanLawDb(project.panLawDb);
        return {
            label,
            inverseAction: {
                type: 'setProjectPanLaw',
                payload: {
                    panLawDb: currentPanLawDb,
                    expectedPanLawDb: panLawDb,
                },
            },
            redoAction: {
                type: 'setProjectPanLaw',
                payload: {
                    panLawDb,
                    expectedPanLawDb: currentPanLawDb,
                },
            },
        };
    },
    execute: (action) => {
        const project = projectStore.value;
        if (!project) {
            return { status: 'conflict', reason: 'No active project is open.' };
        }
        if (!isPanLawDb(action.payload.panLawDb)) {
            return { status: 'conflict', reason: 'Invalid pan law.' };
        }
        const { expectedPanLawDb } = action.payload;
        if (expectedPanLawDb !== undefined) {
            if (!isPanLawDb(expectedPanLawDb)) {
                return { status: 'conflict', reason: 'Invalid pan law.' };
            }
            if (project.panLawDb !== normalizePanLawDb(expectedPanLawDb)) {
                return { status: 'conflict' };
            }
        }
        const nextPanLawDb = normalizePanLawDb(action.payload.panLawDb);
        if (project.panLawDb === nextPanLawDb) {
            return { status: 'no-write' };
        }
        projectStore.set({ ...project, panLawDb: nextPanLawDb });
        setPanLawValue(nextPanLawDb);
        return { status: 'written', afterCommit: markDirty, afterAmbiguousCommit: markDirty };
    },
    validateSessionEntry: (entry) => {
        if (
            !isValidPanLawAction(entry.action) ||
            !isValidPanLawAction(entry.inverseAction) ||
            !isValidPanLawAction(entry.redoAction)
        ) {
            return false;
        }
        if (
            normalizePanLawDb(entry.redoAction.payload.panLawDb) !== normalizePanLawDb(entry.action.payload.panLawDb)
        ) {
            return false;
        }
        const actionExpected = entry.action.payload.expectedPanLawDb;
        const inverseExpected = entry.inverseAction.payload.expectedPanLawDb;
        const redoExpected = entry.redoAction.payload.expectedPanLawDb;
        if (inverseExpected === undefined && redoExpected === undefined) {
            return actionExpected === undefined;
        }
        if (inverseExpected === undefined || redoExpected === undefined) {
            return false;
        }
        if (
            actionExpected !== undefined &&
            normalizePanLawDb(actionExpected) !== normalizePanLawDb(entry.inverseAction.payload.panLawDb)
        ) {
            return false;
        }
        return (
            normalizePanLawDb(inverseExpected) === normalizePanLawDb(entry.action.payload.panLawDb) &&
            normalizePanLawDb(redoExpected) === normalizePanLawDb(entry.inverseAction.payload.panLawDb)
        );
    },
    batchExecution: 'singleton',
    undoable: true,
});
