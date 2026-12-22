import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    pickFiles: vi.fn<() => Promise<File[] | null>>(),
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/Project/useCases/fileDialog', () => ({ pickFiles: mocks.pickFiles }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import references from '#/modules/Project/services/__tests__/fixtures/scalaParity.json';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import {
    getProjectHandlers,
    initProjectDirtyTracking,
    runProjectLoadTransaction,
    setProjectIdentityTransitionDependencies,
} from '#/modules/Project/useCases';

import { ProjectTab } from '../ProjectTab';

const reference = references.parsed.find((entry) => entry.id === 'mixed')!;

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
        mocks.pickFiles.mockResolvedValue([new File([reference.content], 'valid.scl')]);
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

    it('updates the displayed tuning name on import, reverts on undo, and restores on redo', async () => {
        const previousName = projectStore.value!.tuning.name;
        render(<ProjectTab />);

        expect(screen.getByText(previousName)).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /import scala/i }));
        await waitFor(() => {
            expect(screen.getByText(reference.name)).toBeInTheDocument();
        });

        await act(async () => {
            await undo();
        });
        expect(screen.getByText(previousName)).toBeInTheDocument();

        await act(async () => {
            await redo();
        });
        expect(screen.getByText(reference.name)).toBeInTheDocument();
    });
});
