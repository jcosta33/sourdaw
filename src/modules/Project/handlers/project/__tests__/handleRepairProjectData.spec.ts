import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction } from '#/modules/Command/useCases';
import { type AgentProjectRepairState } from '#/modules/CrdtDocument/stores';

import { handleRepairProjectData } from '../handleRepairProjectData';

const mocks = vi.hoisted(() => ({
    agentProjectRepairStateStore: {
        value: null as AgentProjectRepairState | null,
    },
    projectCrdtToStores: vi.fn(),
    rolling: false,
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    isTransportIdle: () => !mocks.rolling,
}));

vi.mock('#/modules/CrdtDocument/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/stores')>()),
    agentProjectRepairStateStore: mocks.agentProjectRepairStateStore,
}));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    projectCrdtToStores: mocks.projectCrdtToStores,
}));

function setRepairState(candidates: AgentProjectRepairState['repairCandidates']): void {
    mocks.agentProjectRepairStateStore.value = {
        audioGraphValid: false,
        detectedRevision: 'rev-test',
        inspectionAvailable: true,
        projectInvariantsValid: false,
        rawProjectRetained: true,
        repairCandidates: candidates,
        status: 'repair-required',
    };
}

describe('handleRepairProjectData', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        vi.clearAllMocks();
        mocks.rolling = false;
        mocks.agentProjectRepairStateStore.value = null;
        clearHandlerRegistry();
        clearUndoHistory();
        registerHandlerMap({ repairProjectData: handleRepairProjectData });
    });

    afterEach(() => {
        clearHandlerRegistry();
        clearUndoHistory();
        mocks.agentProjectRepairStateStore.value = null;
    });

    it('reports no-write when no repair is required', async () => {
        await expect(executeAppAction({ type: 'repairProjectData' })).resolves.toBeUndefined();

        expect(mocks.projectCrdtToStores).not.toHaveBeenCalled();
    });

    it('re-projects every slot from scratch', async () => {
        setRepairState([{ kind: 'repair-project-invariants', targetIds: ['@project/raw/transport'] }]);
        mocks.projectCrdtToStores.mockImplementation(() => {
            mocks.agentProjectRepairStateStore.value = null;
        });

        await expect(executeAppAction({ type: 'repairProjectData' })).resolves.toBeUndefined();

        expect(mocks.projectCrdtToStores).toHaveBeenCalledWith({ resetProjections: true });
    });

    it('reports a conflict when the re-projection leaves the gate up', async () => {
        setRepairState([{ kind: 'repair-project-invariants', targetIds: ['@project/raw/transport'] }]);
        mocks.projectCrdtToStores.mockImplementation(() => {
            // The document is still unhealthy after the repair attempt.
        });

        await expect(executeAppAction({ type: 'repairProjectData' })).rejects.toThrow(
            'Action conflicts with current project state: repairProjectData'
        );
    });

    it('refuses a transport that is rolling when it executes, without re-projecting', async () => {
        setRepairState([{ kind: 'repair-project-invariants', targetIds: ['@project/raw/transport'] }]);
        mocks.rolling = true;

        await expect(executeAppAction({ type: 'repairProjectData' })).rejects.toThrow(
            'Action conflicts with current project state: repairProjectData: The transport started while the repair was dispatched.'
        );

        expect(mocks.projectCrdtToStores).not.toHaveBeenCalled();
        expect(mocks.agentProjectRepairStateStore.value).not.toBeNull();
    });

    it('repairs once the transport is idle again', async () => {
        setRepairState([{ kind: 'repair-project-invariants', targetIds: [] }]);
        mocks.projectCrdtToStores.mockImplementation(() => {
            mocks.agentProjectRepairStateStore.value = null;
        });
        mocks.rolling = true;
        await expect(executeAppAction({ type: 'repairProjectData' })).rejects.toThrow('transport started');
        mocks.rolling = false;

        await expect(executeAppAction({ type: 'repairProjectData' })).resolves.toBeUndefined();

        expect(mocks.projectCrdtToStores).toHaveBeenCalledOnce();
    });

    it('is admitted through the repair gate while every other action is refused', async () => {
        setRepairState([{ kind: 'repair-project-invariants', targetIds: [] }]);
        mocks.projectCrdtToStores.mockImplementation(() => {
            mocks.agentProjectRepairStateStore.value = null;
        });
        registerHandlerMap({
            setTrackPan: {
                describe: () => ({ label: 'Set pan' }),
                execute: () => ({ status: 'written' }),
                undoable: true,
            },
        });

        await expect(
            executeAppAction({ type: 'setTrackPan', payload: { expectedPan: 0, pan: 0.5, trackId: 't' } })
        ).rejects.toThrow('Action conflicts with current project state: setTrackPan');

        await expect(executeAppAction({ type: 'repairProjectData' })).resolves.toBeUndefined();

        // The gate is down once the repair lands, so the same action is admitted.
        await expect(
            executeAppAction({ type: 'setTrackPan', payload: { expectedPan: 0, pan: 0.5, trackId: 't' } })
        ).resolves.toBeUndefined();
        expect(undoStore.value?.past.length).toBeGreaterThan(0);
    });
});
