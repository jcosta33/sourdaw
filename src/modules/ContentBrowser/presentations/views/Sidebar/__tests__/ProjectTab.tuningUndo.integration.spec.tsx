import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';

type UndoHistoryEntry = NonNullable<typeof undoHistoryStore.value>['past'][number];

function expectActionEntry(entry: UndoHistoryEntry | undefined) {
    if (entry?.kind !== 'action') {
        throw new Error(`Expected action undo entry, received ${entry?.kind ?? 'undefined'}`);
    }
    return entry;
}
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import {
    getProjectHandlers,
    initProjectDirtyTracking,
    runProjectLoadTransaction,
    setProjectIdentityTransitionDependencies,
} from '#/modules/Project/useCases';

import { ProjectTab } from '../ProjectTab';

const INLINE_SCL_CONTENT = `${[
    '! custom.scl',
    'Bright twelve',
    '12',
    '150.0',
    '200.0',
    '300.0',
    '400.0',
    '500.0',
    '600.0',
    '700.0',
    '800.0',
    '900.0',
    '1000.0',
    '1100.0',
    '2/1',
].join('\n')}\n`;
const EXPECTED_IMPORTED_NAME = 'Unnamed';

function selectBrowserFile(file: File) {
    return vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
        expect(this.type).toBe('file');
        expect(this.accept).toBe('.scl');
        Object.defineProperty(this, 'files', { configurable: true, value: [file] });
        this.dispatchEvent(new Event('change'));
    });
}

describe('ProjectTab Scala import undo/redo integration', () => {
    let stopDirtyTracking: (() => void) | undefined;
    let bridgeDescriptor: PropertyDescriptor | undefined;

    beforeEach(async () => {
        vi.clearAllMocks();
        fillActionDispatchRegisteredPorts();
        bridgeDescriptor = Object.getOwnPropertyDescriptor(window, 'sourdaw');
        Reflect.deleteProperty(window, 'sourdaw');
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getProjectHandlers());
        clearUndoHistory();
        resetCrdtProjectAuthority('ProjectTab tuning integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        flushAutomergeStorageWrites();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transaction = runProjectLoadTransaction();
        await expect(transaction.prepare()).resolves.toBe(true);
        expect(transaction.activate()).toBe(true);
        stopDirtyTracking = initProjectDirtyTracking();
    });

    afterEach(() => {
        stopDirtyTracking?.();
        clearUndoHistory();
        clearHandlerRegistry();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
        if (bridgeDescriptor) {
            Object.defineProperty(window, 'sourdaw', bridgeDescriptor);
        } else {
            Reflect.deleteProperty(window, 'sourdaw');
        }
    });

    it('updates displayed tuning name, frequencies, and undo history across import, undo, and redo', async () => {
        const previousTuning = structuredClone(projectStore.value!.tuning);
        const picker = selectBrowserFile(new File([INLINE_SCL_CONTENT], 'custom.scl'));
        render(<ProjectTab />);

        expect(screen.getByText(previousTuning.name)).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /import scala/i }));
        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalled();
        });
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('Imported scale'), 'success');
        expect(screen.getByText(EXPECTED_IMPORTED_NAME)).toBeInTheDocument();

        expect(picker).toHaveBeenCalledOnce();
        const importedTuning = structuredClone(projectStore.value!.tuning);
        expect(importedTuning.name).toBe(EXPECTED_IMPORTED_NAME);
        expect(importedTuning.frequencies).toHaveLength(128);
        expect(importedTuning.frequencies).not.toEqual(previousTuning.frequencies);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(expectActionEntry(undoHistoryStore.value?.past[0]).action.type).toBe('setProjectTuning');

        await act(async () => {
            await undo();
        });
        expect(screen.getByText(previousTuning.name)).toBeInTheDocument();
        expect(projectStore.value?.tuning).toEqual(previousTuning);
        expect(projectStore.value?.tuning.frequencies).toHaveLength(128);
        expect(undoHistoryStore.value?.past).toHaveLength(0);

        await act(async () => {
            await redo();
        });
        expect(screen.getByText(EXPECTED_IMPORTED_NAME)).toBeInTheDocument();
        expect(projectStore.value?.tuning).toEqual(importedTuning);
        expect(projectStore.value?.tuning.frequencies).toHaveLength(128);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });
});
