import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    events: [] as string[],
    isTransportIdle: vi.fn(),
    notifyUser: vi.fn(),
    resetAudioGraph: vi.fn(),
    resetCrdtProject: vi.fn(),
    saveProject: vi.fn(),
    /** How many take commits have settled, as the Transport counts them. */
    settledTakes: { value: 0 },
    stopPlayback: vi.fn(),
    settleProjectSwitchPluginTeardown: vi.fn<(outcome: 'switched' | 'refused') => void>(),
    unloadPlugin: vi.fn(),
    unloadPluginsBeforeProjectSwitch: vi.fn(),
    lostBranches: [] as { branchId: string; name: string }[],
    confirmUser: vi.fn<(options: { title?: string }) => Promise<boolean>>(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({ resetAudioGraph: mocks.resetAudioGraph }));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureProjectRootIdentity: () => 'root-identity',
    getBranchesLostOnReplacement: () => ({ lost: mocks.lostBranches }),
    resetCrdtProject: mocks.resetCrdtProject,
}));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: mocks.confirmUser }));
vi.mock('#/modules/PluginHost/useCases', () => ({
    captureExternalPluginAttachment: () => null,
    settleProjectSwitchPluginTeardown: mocks.settleProjectSwitchPluginTeardown,
    unloadPlugin: mocks.unloadPlugin,
    unloadPluginsBeforeProjectSwitch: mocks.unloadPluginsBeforeProjectSwitch,
}));
vi.mock('#/modules/Transport/useCases', () => ({
    countSettledTakes: () => mocks.settledTakes.value,
    isTransportIdle: mocks.isTransportIdle,
    stopPlayback: mocks.stopPlayback,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('../../saveProject/saveProject', () => ({ saveProject: mocks.saveProject }));

import { approvedBranchLoss } from '../approvedBranchLoss';
import { committedProject } from '../committedProjectAuthority';
import { resetCrdtProjectWithTransportStopped } from '../resetCrdtProjectWithTransportStopped';
import { unsavedClosedTakes } from '../unsavedClosedTakes';

const replaced = { status: 'replaced', finalize: vi.fn() };

/** A take commit settles into the open project. */
function closeTake(): void {
    mocks.settledTakes.value++;
}

/** The Save command's contract: a successful save records the takes settled at its snapshot. */
function saveThroughSnapshot(saved = true): Promise<boolean> {
    const settledAtSnapshot = mocks.settledTakes.value;
    mocks.events.push('save');
    if (saved) {
        unsavedClosedTakes.markSavedThrough(settledAtSnapshot);
    }
    return Promise.resolve(saved);
}

describe('resetCrdtProjectWithTransportStopped', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // Each case opens with a project that owes nothing for the takes before it.
        unsavedClosedTakes.acknowledgeAll();
        mocks.events.length = 0;
        mocks.isTransportIdle.mockReturnValue(true);
        mocks.stopPlayback.mockImplementation(() => {
            mocks.events.push('stop');
            return Promise.resolve();
        });
        mocks.resetAudioGraph.mockImplementation(() => {
            mocks.events.push('reset-graph');
        });
        mocks.unloadPluginsBeforeProjectSwitch.mockImplementation(() => {
            mocks.events.push('unload-plugins');
            return Promise.resolve();
        });
        mocks.saveProject.mockImplementation(() => saveThroughSnapshot());
        mocks.resetCrdtProject.mockResolvedValue(replaced);
        mocks.lostBranches = [];
        approvedBranchLoss.clear();
    });

    /** A reset that asks its switch check, as the real one does, before it replaces anything. */
    function resetHonouringTheSwitchCheck(beforeFirstCheck: () => void): void {
        let attempts = 0;
        mocks.resetCrdtProject.mockImplementation(
            (_name: string, onAuthorityReplaced: () => void, isQuietAtSwitch: () => boolean) => {
                attempts++;
                if (attempts === 1) {
                    beforeFirstCheck();
                }
                if (!isQuietAtSwitch()) {
                    return Promise.resolve({ status: 'transport-active' });
                }
                onAuthorityReplaced();
                return Promise.resolve(replaced);
            }
        );
    }

    it('asks again for a branch that appeared after the approval, and keeps the project on Cancel', async () => {
        mocks.lostBranches = [{ branchId: 'idea', name: 'Idea' }];
        mocks.confirmUser.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        const onReplaced = vi.fn();
        resetHonouringTheSwitchCheck(() => {
            mocks.lostBranches = [
                { branchId: 'idea', name: 'Idea' },
                { branchId: 'late', name: 'Late' },
            ];
        });

        await expect(resetCrdtProjectWithTransportStopped('Song', onReplaced, () => true)).resolves.toEqual({
            status: 'refused',
            reason: 'superseded',
        });

        expect(mocks.confirmUser).toHaveBeenCalledTimes(2);
        expect(mocks.confirmUser.mock.calls[1]?.[0].title).toContain('delete 2 branches?');
        expect(onReplaced).not.toHaveBeenCalled();
    });

    it('replaces the project once the user approved the branch that appeared', async () => {
        mocks.confirmUser.mockResolvedValue(true);
        resetHonouringTheSwitchCheck(() => {
            mocks.lostBranches = [{ branchId: 'late', name: 'Late' }];
        });

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true)).resolves.toBe(replaced);

        expect(mocks.confirmUser).toHaveBeenCalledOnce();
    });

    it('resets once, without stopping or saving anything, when the transport is idle and no take closed', async () => {
        const onReplaced = vi.fn();

        await expect(resetCrdtProjectWithTransportStopped('Song', onReplaced, () => true)).resolves.toBe(replaced);

        expect(mocks.resetCrdtProject).toHaveBeenCalledExactlyOnceWith(
            'Song',
            expect.any(Function),
            expect.any(Function)
        );
        expect(mocks.stopPlayback).not.toHaveBeenCalled();
        expect(mocks.saveProject).not.toHaveBeenCalled();
        expect(mocks.resetAudioGraph).not.toHaveBeenCalled();
        expect(mocks.unloadPluginsBeforeProjectSwitch).not.toHaveBeenCalled();
    });

    it('tells the caller once the authority is replaced and records the committed project', async () => {
        const onReplaced = vi.fn();
        const generationBefore = committedProject.generation;
        mocks.resetCrdtProject.mockImplementationOnce((_name: string, onAuthorityReplaced: () => void) => {
            expect(onReplaced).not.toHaveBeenCalled();
            expect(committedProject.generation).toBe(generationBefore);
            onAuthorityReplaced();
            return Promise.resolve(replaced);
        });

        await resetCrdtProjectWithTransportStopped('Song', onReplaced, () => true);

        expect(onReplaced).toHaveBeenCalledOnce();
        // The real switch is what moves the committed generation a delayed
        // readiness report compares against.
        expect(committedProject.generation).toBe(generationBefore + 1);
    });

    it("drops the outgoing project's plugin carries in the switch's own turn", async () => {
        let settledAtSwitch: unknown[][] = [];
        mocks.resetCrdtProject.mockImplementationOnce((_name: string, onAuthorityReplaced: () => void) => {
            expect(mocks.settleProjectSwitchPluginTeardown).not.toHaveBeenCalled();
            onAuthorityReplaced();
            settledAtSwitch = [...mocks.settleProjectSwitchPluginTeardown.mock.calls];
            return Promise.resolve(replaced);
        });

        await resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true);

        expect(settledAtSwitch).toEqual([['switched']]);
        expect(mocks.settleProjectSwitchPluginTeardown).toHaveBeenCalledOnce();
    });

    it("keeps the outgoing project's plugin carries when a lap's teardown ends in a refusal", async () => {
        let wanted = true;
        mocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        mocks.unloadPluginsBeforeProjectSwitch.mockImplementationOnce(() => {
            wanted = false;
            return Promise.resolve();
        });

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => wanted)).resolves.toEqual({
            status: 'refused',
            reason: 'superseded',
        });

        // The lap tore the plugins down carrying their live state, and nothing
        // dropped it: the caller's rebuild of the outgoing graph consumes it.
        expect(mocks.unloadPluginsBeforeProjectSwitch).toHaveBeenCalledOnce();
        expect(mocks.unloadPlugin).not.toHaveBeenCalled();
        expect(mocks.settleProjectSwitchPluginTeardown).not.toHaveBeenCalled();
    });

    it('hands every attempt a check that is quiet only when the transport is idle and no take closed unsaved', async () => {
        mocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });

        await resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true);

        const [, , firstCheck] = mocks.resetCrdtProject.mock.calls[0] as [string, () => void, () => boolean];
        const [, , secondCheck] = mocks.resetCrdtProject.mock.calls[1] as [string, () => void, () => boolean];
        expect(secondCheck).toBe(firstCheck);
        expect(firstCheck()).toBe(true);
        mocks.isTransportIdle.mockReturnValue(false);
        expect(firstCheck()).toBe(false);
        mocks.isTransportIdle.mockReturnValue(true);
        closeTake();
        expect(firstCheck()).toBe(false);
    });

    it('waits for each stop before it asks again and returns the first settled answer', async () => {
        const stop = Promise.withResolvers<void>();
        mocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        mocks.stopPlayback.mockReturnValueOnce(stop.promise);

        const reset = resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true);
        await vi.waitFor(() => expect(mocks.stopPlayback).toHaveBeenCalledOnce());
        await Promise.resolve();
        expect(mocks.resetCrdtProject).toHaveBeenCalledOnce();
        stop.resolve();

        await expect(reset).resolves.toBe(replaced);
        expect(mocks.resetCrdtProject).toHaveBeenCalledTimes(2);
    });

    it('stops once per refusal and keeps asking until the reset settles', async () => {
        mocks.resetCrdtProject
            .mockResolvedValueOnce({ status: 'transport-active' })
            .mockResolvedValueOnce({ status: 'transport-active' })
            .mockResolvedValueOnce({ status: 'transport-active' });

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true)).resolves.toBe(replaced);

        expect(mocks.resetCrdtProject).toHaveBeenCalledTimes(4);
        expect(mocks.stopPlayback).toHaveBeenCalledTimes(3);
    });

    it('passes a refusal through untouched', async () => {
        const refused = { status: 'refused', reason: 'session-active' };
        const generationBefore = committedProject.generation;
        mocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' }).mockResolvedValueOnce(refused);

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true)).resolves.toBe(refused);

        expect(committedProject.generation).toBe(generationBefore);
    });

    it('refuses as superseded, without asking again, when the caller no longer wants the replacement', async () => {
        let wanted = true;
        mocks.resetCrdtProject.mockImplementationOnce(() => {
            wanted = false;
            return Promise.resolve({ status: 'transport-active' });
        });

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => wanted)).resolves.toEqual({
            status: 'refused',
            reason: 'superseded',
        });

        expect(mocks.resetCrdtProject).toHaveBeenCalledOnce();
    });

    it('keeps the outgoing project when the caller gives up while the reset awaits its durable steps', async () => {
        let wanted = true;
        const onReplaced = vi.fn();
        const generationBefore = committedProject.generation;
        mocks.resetCrdtProject.mockImplementationOnce(
            async (_name: string, onAuthorityReplaced: () => void, isQuietAtSwitch: () => boolean) => {
                await Promise.resolve();
                wanted = false;
                if (!isQuietAtSwitch()) {
                    return { status: 'transport-active' };
                }
                onAuthorityReplaced();
                return replaced;
            }
        );

        await expect(resetCrdtProjectWithTransportStopped('Song', onReplaced, () => wanted)).resolves.toEqual({
            status: 'refused',
            reason: 'superseded',
        });

        expect(onReplaced).not.toHaveBeenCalled();
        expect(committedProject.generation).toBe(generationBefore);
        expect(mocks.resetCrdtProject).toHaveBeenCalledOnce();
        expect(mocks.stopPlayback).not.toHaveBeenCalled();
        expect(mocks.resetAudioGraph).not.toHaveBeenCalled();
    });

    it('refuses as superseded after a stop, without tearing anything down, when the caller gave up meanwhile', async () => {
        let wanted = true;
        closeTake();
        mocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        mocks.stopPlayback.mockImplementationOnce(() => {
            wanted = false;
            return Promise.resolve();
        });

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => wanted)).resolves.toEqual({
            status: 'refused',
            reason: 'superseded',
        });

        expect(mocks.resetCrdtProject).toHaveBeenCalledOnce();
        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(mocks.resetAudioGraph).not.toHaveBeenCalled();
    });

    it('refuses as superseded, without asking again, when the caller gave up during the teardown', async () => {
        let wanted = true;
        mocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        mocks.unloadPluginsBeforeProjectSwitch.mockImplementationOnce(() => {
            wanted = false;
            return Promise.resolve();
        });

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => wanted)).resolves.toEqual({
            status: 'refused',
            reason: 'superseded',
        });

        expect(mocks.resetCrdtProject).toHaveBeenCalledOnce();
    });

    it('rejects, without asking again, when the stop rejects', async () => {
        mocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        mocks.stopPlayback.mockRejectedValueOnce(new Error('recorder flush failed'));

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true)).rejects.toThrow(
            'recorder flush failed'
        );

        expect(mocks.resetCrdtProject).toHaveBeenCalledOnce();
    });

    it('saves a take that closed before the replacement began, then asks', async () => {
        closeTake();

        await resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true);

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(unsavedClosedTakes.hasUnsaved()).toBe(false);
        expect(mocks.resetCrdtProject).toHaveBeenCalledOnce();
        expect(mocks.stopPlayback).not.toHaveBeenCalled();
    });

    it('stops, saves what closed, tears the graph and plugins down again, and only then asks again', async () => {
        mocks.resetCrdtProject.mockImplementation(() => {
            if (mocks.events.length === 0) {
                mocks.events.push('refused');
                return Promise.resolve({ status: 'transport-active' });
            }
            mocks.events.push('switch');
            return Promise.resolve(replaced);
        });
        mocks.stopPlayback.mockImplementation(() => {
            mocks.events.push('stop');
            closeTake();
            return Promise.resolve();
        });

        await resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true);

        expect(mocks.events).toEqual(['refused', 'stop', 'save', 'reset-graph', 'unload-plugins', 'switch']);
    });

    it('saves again for a take that closes during the save itself', async () => {
        closeTake();
        mocks.saveProject.mockImplementationOnce(async () => {
            const saved = await saveThroughSnapshot();
            closeTake();
            return saved;
        });
        mocks.resetCrdtProject.mockImplementation((_name: string, _onReplaced: () => void, isQuiet: () => boolean) =>
            Promise.resolve(isQuiet() ? replaced : { status: 'transport-active' })
        );

        await resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true);

        expect(mocks.saveProject).toHaveBeenCalledTimes(2);
        expect(unsavedClosedTakes.hasUnsaved()).toBe(false);
    });

    it('tells the user the take is discarded, and still asks, when the outgoing project cannot be saved', async () => {
        closeTake();
        mocks.saveProject.mockImplementation(() => saveThroughSnapshot(false));

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true)).resolves.toBe(replaced);

        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Recording discarded — the take could not be saved to the project you are leaving.',
            'warning'
        );
    });

    it('lets the switch through after a failed save instead of saving the same take again', async () => {
        closeTake();
        mocks.saveProject.mockImplementation(() => saveThroughSnapshot(false));
        mocks.resetCrdtProject.mockImplementation((_name: string, _onReplaced: () => void, isQuiet: () => boolean) =>
            Promise.resolve(isQuiet() ? replaced : { status: 'transport-active' })
        );

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true)).resolves.toBe(replaced);

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(mocks.resetCrdtProject).toHaveBeenCalledOnce();
    });

    it('says nothing when the reset refuses after the save failed, because the user stays in the project with the take', async () => {
        const refused = { status: 'refused', reason: 'session-active' };
        closeTake();
        mocks.saveProject.mockImplementation(() => saveThroughSnapshot(false));
        mocks.resetCrdtProject.mockResolvedValueOnce(refused);

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true)).resolves.toBe(refused);

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(unsavedClosedTakes.hasUnsaved()).toBe(true);
    });

    it('tells the user once, only after the reset replaced the project, when the save failed', async () => {
        closeTake();
        mocks.saveProject.mockImplementation(() => saveThroughSnapshot(false));
        mocks.resetCrdtProject
            .mockImplementationOnce(() => {
                expect(mocks.notifyUser).not.toHaveBeenCalled();
                return Promise.resolve({ status: 'transport-active' });
            })
            .mockImplementationOnce(() => {
                expect(mocks.notifyUser).not.toHaveBeenCalled();
                return Promise.resolve(replaced);
            });

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true)).resolves.toBe(replaced);

        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Recording discarded — the take could not be saved to the project you are leaving.',
            'warning'
        );
    });

    it('says nothing when the save failed but a later save of the same project succeeded before the switch', async () => {
        closeTake();
        mocks.saveProject
            .mockImplementationOnce(() => saveThroughSnapshot(false))
            .mockImplementationOnce(() => saveThroughSnapshot());
        mocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        mocks.stopPlayback.mockImplementationOnce(() => {
            closeTake();
            return Promise.resolve();
        });

        await resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true);

        expect(mocks.saveProject).toHaveBeenCalledTimes(2);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('says nothing when the save failed and the caller gave up before the switch', async () => {
        let wanted = true;
        closeTake();
        mocks.saveProject.mockImplementation(() => {
            wanted = false;
            return saveThroughSnapshot(false);
        });

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => wanted)).resolves.toEqual({
            status: 'refused',
            reason: 'superseded',
        });

        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('refuses as superseded, without a reset call, when the caller gave up during the first save', async () => {
        let wanted = true;
        closeTake();
        mocks.saveProject.mockImplementation(() => {
            wanted = false;
            return saveThroughSnapshot();
        });

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => wanted)).resolves.toEqual({
            status: 'refused',
            reason: 'superseded',
        });

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(mocks.resetCrdtProject).not.toHaveBeenCalled();
    });

    it('never saves or warns for a replacement that discards the outgoing project, yet acknowledges the take so the switch is not refused', async () => {
        closeTake();
        mocks.saveProject.mockImplementation(() => saveThroughSnapshot(false));

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true, 'discard')).resolves.toBe(
            replaced
        );

        const [, , isQuietAtSwitch] = mocks.resetCrdtProject.mock.calls[0] as [string, () => void, () => boolean];
        expect(unsavedClosedTakes.hasUnsaved()).toBe(false);
        expect(isQuietAtSwitch()).toBe(true);
        expect(mocks.saveProject).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('never saves for a discarding replacement when a take closes during its own stop', async () => {
        mocks.saveProject.mockImplementation(() => saveThroughSnapshot(false));
        mocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        mocks.stopPlayback.mockImplementationOnce(() => {
            closeTake();
            return Promise.resolve();
        });

        await expect(resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true, 'discard')).resolves.toBe(
            replaced
        );

        expect(mocks.saveProject).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(unsavedClosedTakes.hasUnsaved()).toBe(false);
    });

    it('does not tell the user anything when the save succeeds', async () => {
        closeTake();

        await resetCrdtProjectWithTransportStopped('Song', vi.fn(), () => true);

        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });
});
