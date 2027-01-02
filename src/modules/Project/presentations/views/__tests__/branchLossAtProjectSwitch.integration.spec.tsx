import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { BranchManagerDialog } from '#/modules/CrdtDocument/presentations/views';
import { branchStore } from '#/modules/CrdtDocument/stores';
import {
    agentProjectInspectionPort,
    beginBranchSession,
    branchSwitchTransport,
    captureProjectRootIdentity,
    createCrdtProject,
    endBranchSession,
    getCrdtDoc,
    initBranchState,
    sessionUndoWitnessStampPort,
    whenBranchStateSettled,
} from '#/modules/CrdtDocument/useCases';
import { type ConfirmUserOptions } from '#/utils/Notification/confirmUser';

import { resetCrdtProjectWithTransportStopped } from '../../../useCases/projectPersistence/helpers/resetCrdtProjectWithTransportStopped';
import { confirmBranchLoss } from '../../../useCases/projectPersistence/saveProject/confirmBranchLoss';

const mocks = vi.hoisted(() => ({
    confirmUser: vi.fn<(options: ConfirmUserOptions) => Promise<boolean>>(),
    resetAudioGraph: vi.fn(),
    stopPlayback: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: mocks.confirmUser }));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    resetAudioGraph: mocks.resetAudioGraph,
}));
vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    countSettledTakes: () => 0,
    isTransportIdle: () => true,
    stopPlayback: mocks.stopPlayback,
}));

registerProjectSlotProjections();
branchSwitchTransport.configure({
    isIdle: () => true,
    stop: () => Promise.resolve(),
    hasActiveRecording: () => false,
    stopRecording: () => Promise.resolve(),
});

/**
 * A lock manager that can pause the reset at its two waits around the durable
 * record: before it is written, and after it is written but before the reset
 * hears back.
 */
function createPausableLocks() {
    const controlled = createControlledLockManager();
    let pause: { at: 'before-record' | 'after-record'; reached: () => void; resume: Promise<void> } | null = null;
    let recording = false;

    async function request(name: string, options: LockOptions, callback: LockGrantedCallback<unknown>) {
        if (name.startsWith('sourdaw:branch-reset:') && pause) {
            recording = true;
            if (pause.at === 'before-record') {
                const { reached, resume } = pause;
                pause = null;
                reached();
                await resume;
            }
        }
        const holdsAnswer = recording && name === 'sourdaw:branch-state' && pause?.at === 'after-record';
        const paused = holdsAnswer ? pause : null;
        if (paused) {
            pause = null;
        }
        const value = await controlled.locks.request(name, options, callback);
        if (paused) {
            paused.reached();
            await paused.resume;
        }
        return value;
    }

    function pauseReset(at: 'before-record' | 'after-record') {
        const reached = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        pause = { at, reached: () => reached.resolve(), resume: resume.promise };
        return { reached: reached.promise, resume: () => resume.resolve() };
    }

    return { locks: { request }, pauseReset };
}

function openBranches() {
    const state = branchStore.value;
    if (!state) {
        throw new Error('Expected branch state');
    }
    return { names: state.branches.map(({ name }) => name), activeBranchId: state.activeBranchId };
}

function storedEnvelope(): unknown {
    const raw = window.localStorage.getItem('sourdaw-branch-state');
    return raw === null ? null : JSON.parse(raw);
}

/** Asks for a branch the way a musician does: the Fork button of the branch manager. */
function pressFork(name: string): void {
    fireEvent.change(screen.getByLabelText('New branch name'), { target: { value: name } });
    fireEvent.click(screen.getByRole('button', { name: 'Create branch' }));
}

/** The dialog clears the name only once the branch has been written. */
async function forkBranch(name: string): Promise<void> {
    pressFork(name);
    await waitFor(() => expect(screen.getByLabelText('New branch name')).toHaveValue(''));
}

describe('resetCrdtProjectWithTransportStopped with real branches', () => {
    let pausable: ReturnType<typeof createPausableLocks>;

    beforeEach(async () => {
        vi.clearAllMocks();
        window.localStorage.clear();
        pausable = createPausableLocks();
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        vi.stubGlobal('navigator', { ...navigator, locks: pausable.locks });
        fillCommandRegisteredPorts();
        sessionUndoWitnessStampPort.setProvider(() => undefined);
        agentProjectInspectionPort.setProvider(() => ({
            audioGraphValid: true,
            projectInvariantsValid: true,
            targetFingerprints: {},
        }));
        initBranchState();
        await whenBranchStateSettled();
        await createCrdtProject('Night Session');
        render(<BranchManagerDialog onClose={() => undefined} />);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('names Main for a branch forked inside a session, keeps all on Cancel and asks once', async () => {
        const session = await beginBranchSession();
        if (session.status !== 'begun') {
            throw new Error(`session refused (${session.reason})`);
        }
        await forkBranch('Idea');
        const branches = openBranches();
        const rootIdentity = captureProjectRootIdentity();
        const root = getCrdtDoc('root');
        mocks.confirmUser.mockResolvedValueOnce(false);

        await expect(confirmBranchLoss()).resolves.toBe('stay');

        expect(mocks.confirmUser.mock.calls[0]?.[0].fate?.removes.names?.map(({ name }) => name)).toEqual(['“Main”']);
        expect(openBranches()).toEqual(branches);
        expect(captureProjectRootIdentity()).toBe(rootIdentity);
        expect(getCrdtDoc('root')).toBe(root);

        mocks.confirmUser.mockClear();
        mocks.confirmUser.mockResolvedValue(true);
        await expect(confirmBranchLoss()).resolves.toBe('leave');
        // A replacement leaves the session between its question and its switch.
        await endBranchSession(session.handle);
        const reset = await resetCrdtProjectWithTransportStopped(
            'Next',
            () => undefined,
            () => true
        );

        expect(reset.status).toBe('replaced');
        expect(mocks.confirmUser).toHaveBeenCalledOnce();
        expect(openBranches()).toEqual({ names: ['Main'], activeBranchId: 'main' });
    });

    it('replaces the project once the user agrees to delete the other branches', async () => {
        await forkBranch('Idea');
        mocks.confirmUser.mockResolvedValue(true);
        const outgoingRoot = captureProjectRootIdentity();

        const reset = await resetCrdtProjectWithTransportStopped(
            'Next',
            () => undefined,
            () => true
        );

        expect(reset.status).toBe('replaced');
        expect(mocks.confirmUser).toHaveBeenCalledOnce();
        expect(openBranches()).toEqual({ names: ['Main'], activeBranchId: 'main' });
        expect(captureProjectRootIdentity()).not.toBe(outgoingRoot);
    });

    it('asks again for a branch added while the reset waits, and Cancel keeps everything', async () => {
        await forkBranch('Idea');
        mocks.confirmUser.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        const paused = pausable.pauseReset('before-record');
        const reset = resetCrdtProjectWithTransportStopped(
            'Next',
            () => undefined,
            () => true
        );
        await paused.reached;

        await forkBranch('Late');
        const branches = openBranches();
        const rootIdentity = captureProjectRootIdentity();
        const root = getCrdtDoc('root');
        paused.resume();

        await expect(reset).resolves.toEqual({ status: 'refused', reason: 'declined' });
        expect(mocks.confirmUser).toHaveBeenCalledTimes(2);
        expect(mocks.confirmUser.mock.calls[1]?.[0].fate?.removes.names?.map(({ name }) => name)).toEqual([
            '“Main”',
            '“Idea”',
        ]);
        expect(branches.names).toEqual(['Main', 'Idea', 'Late']);
        expect(openBranches()).toEqual(branches);
        expect(captureProjectRootIdentity()).toBe(rootIdentity);
        expect(getCrdtDoc('root')).toBe(root);
        expect(storedEnvelope()).toMatchObject({ reset: null });
    });

    it('refuses a branch write made once the reset is recorded, then asks again before the switch', async () => {
        await forkBranch('Idea');
        mocks.confirmUser.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        const paused = pausable.pauseReset('after-record');
        const reset = resetCrdtProjectWithTransportStopped(
            'Next',
            () => undefined,
            () => true
        );
        await paused.reached;
        const projections: string[] = [];
        const unsubscribe = branchStore.subscribe((state) => {
            projections.push(state?.branches.map(({ name }) => name).join() ?? '');
        });
        const rootIdentity = captureProjectRootIdentity();

        pressFork('Late');
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not create branch "Late"');
        expect(openBranches()).toMatchObject({ names: ['Main', 'Idea'] });
        // The refused fork installs its rollback root, which voids the earlier approval.
        expect(captureProjectRootIdentity()).not.toBe(rootIdentity);
        paused.resume();

        await expect(reset).resolves.toEqual({ status: 'refused', reason: 'declined' });
        unsubscribe();
        expect(mocks.confirmUser).toHaveBeenCalledTimes(2);
        expect(mocks.confirmUser.mock.calls[1]?.[0].fate?.removes.names?.map(({ name }) => name)).toEqual(['“Main”']);
        // The reset's Main-only list never reached the live store.
        expect(projections.filter((names) => names === 'Main')).toEqual([]);
        expect(openBranches()).toMatchObject({ names: ['Main', 'Idea'] });
        expect(storedEnvelope()).toMatchObject({ reset: null });
    });
});
