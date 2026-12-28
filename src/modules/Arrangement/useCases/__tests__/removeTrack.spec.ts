import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { logger } from '#/infra/logger/appLogger';
import {
    createCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { getTrackById } from '../../repositories/track/getTrackById';
import { getTrackState } from '../../repositories/track/getTrackState';
import { setTrackState } from '../../repositories/track/setTrackState';
import { removeTrack } from '../removeTrack';

const ownerUseCases = vi.hoisted(() => ({
    getTrackStrip: vi.fn(),
    removeAutomationLanesForTrack: vi.fn(),
    removeMidiClipData: vi.fn(),
    removeTrackStrip: vi.fn(),
    stopTrackInputMonitoring: vi.fn(),
    removeBusStrip: vi.fn(),
    setTrackOutput: vi.fn(),
    getAllSidechainRoutes: vi.fn().mockReturnValue([]),
    removeSidechainRoute: vi.fn(),
    removeClipSatelliteData: vi.fn(),
    unloadPluginCarryingLiveState: vi.fn(),
}));

vi.mock('../../repositories/track/getTrackState', () => ({
    getTrackState: vi.fn(),
}));
vi.mock('../../repositories/track/getTrackById', () => ({
    getTrackById: vi.fn(),
}));
vi.mock('../../repositories/track/setTrackState', () => ({
    setTrackState: vi.fn(),
}));
vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    removeAutomationLanesForTrack: ownerUseCases.removeAutomationLanesForTrack,
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    removeMidiClipData: ownerUseCases.removeMidiClipData,
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getTrackStrip: ownerUseCases.getTrackStrip,
    removeTrackStrip: ownerUseCases.removeTrackStrip,
    stopTrackInputMonitoring: ownerUseCases.stopTrackInputMonitoring,
    removeBusStrip: ownerUseCases.removeBusStrip,
    setTrackOutput: ownerUseCases.setTrackOutput,
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    unloadPluginCarryingLiveState: ownerUseCases.unloadPluginCarryingLiveState,
}));
vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    getAllSidechainRoutes: ownerUseCases.getAllSidechainRoutes,
    removeSidechainRoute: ownerUseCases.removeSidechainRoute,
}));
vi.mock('../../stores/takeLaneStore', () => ({
    takeLaneStore: {
        value: { lanes: [] },
        set: vi.fn(),
    },
}));
vi.mock('../clip/removeClipSatelliteData', () => ({
    removeClipSatelliteData: ownerUseCases.removeClipSatelliteData,
}));

const mockEventBus = {
    emit: vi.fn(),
};

describe('removeTrack', () => {
    beforeEach(() => {
        injectDependencies(removeTrack, { eventBus: mockEventBus });
        vi.mocked(getTrackState).mockReset();
        vi.mocked(getTrackById).mockReset();
        vi.mocked(setTrackState).mockReset();
        mockEventBus.emit.mockReset();
        ownerUseCases.getTrackStrip.mockReset();
        ownerUseCases.getTrackStrip.mockReturnValue(undefined);
        ownerUseCases.removeAutomationLanesForTrack.mockReset();
        ownerUseCases.removeMidiClipData.mockReset();
        ownerUseCases.removeTrackStrip.mockReset();
        ownerUseCases.stopTrackInputMonitoring.mockReset();
        ownerUseCases.removeBusStrip.mockReset();
        ownerUseCases.setTrackOutput.mockReset();
        ownerUseCases.getAllSidechainRoutes.mockReset();
        ownerUseCases.getAllSidechainRoutes.mockReturnValue([]);
        ownerUseCases.removeSidechainRoute.mockReset();
        ownerUseCases.removeClipSatelliteData.mockReset();
        ownerUseCases.unloadPluginCarryingLiveState.mockReset();
        ownerUseCases.unloadPluginCarryingLiveState.mockResolvedValue(undefined);
    });

    describe('hosted plugin release', () => {
        function hostedTrack(id: string, instanceIds: readonly string[]) {
            return {
                id,
                name: id,
                kind: 'audio' as const,
                clips: [],
                alternatives: [],
                outputId: 'master',
                sends: [],
                parentId: null,
                devices: instanceIds.map((instanceId) => ({
                    id: `${instanceId}-device`,
                    type: 'external-plugin',
                    externalInstanceId: instanceId,
                })),
            };
        }

        function stageRemoval(track: ReturnType<typeof hostedTrack>): void {
            vi.mocked(getTrackState).mockReturnValue({ tracks: [track as never], selectedTrackId: null });
            vi.mocked(getTrackById).mockReturnValue(track as never);
        }

        function commitTracksToDocument(tracks: readonly unknown[]): void {
            mutateCrdtDoc<{ tracks: unknown }>({
                id: 'root',
                changeFn: (document) => {
                    document.tracks = { tracks, selectedTrackId: null };
                },
            });
        }

        beforeEach(() => {
            resetCrdtProjectAuthority('removeTrack plugin release test');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();
        });

        afterEach(() => {
            removeCrdtDoc('root');
        });

        it('releases the instances of a track removed on the default path once committed truth drops it', async () => {
            const track = hostedTrack('t1', ['inst-a', 'inst-b']);
            commitTracksToDocument([track]);
            stageRemoval(track);

            removeTrack('t1');
            expect(ownerUseCases.unloadPluginCarryingLiveState).not.toHaveBeenCalled();
            commitTracksToDocument([]);

            await vi.waitFor(() => {
                expect(ownerUseCases.unloadPluginCarryingLiveState.mock.calls).toEqual([['inst-a'], ['inst-b']]);
            });
        });

        it('logs the failed teardown of a direct removal, naming the track', async () => {
            const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
            const track = hostedTrack('t1', ['inst-a']);
            stageRemoval(track);
            ownerUseCases.unloadPluginCarryingLiveState.mockRejectedValueOnce(new Error('host gone'));

            removeTrack('t1');

            await vi.waitFor(() => {
                expect(warn).toHaveBeenCalledWith(expect.stringContaining('removed track t1 failed'));
            });
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('instance inst-a: host gone'));
            warn.mockRestore();
        });

        it('releases nothing for a track that has no hosted plugin', async () => {
            const track = hostedTrack('t1', []);
            stageRemoval(track);

            const result = removeTrack('t1');
            if (!result.removed) {
                throw new Error('Expected the track removal to be staged');
            }
            await result.finalizeRuntimeRemoval();

            expect(ownerUseCases.unloadPluginCarryingLiveState).not.toHaveBeenCalled();
        });

        it('releases a deferred removal only when finalizeRuntimeRemoval runs, and only once', async () => {
            const track = hostedTrack('t1', ['inst-a']);
            stageRemoval(track);

            const result = removeTrack('t1', { deferRuntimeEffects: true, suppressRemovedEvent: true });
            if (!result.removed) {
                throw new Error('Expected the track removal to be staged');
            }
            expect(ownerUseCases.unloadPluginCarryingLiveState).not.toHaveBeenCalled();

            await Promise.all([result.finalizeRuntimeRemoval(), result.finalizeRuntimeRemoval()]);
            expect(ownerUseCases.unloadPluginCarryingLiveState.mock.calls).toEqual([['inst-a']]);

            await result.finalizeRuntimeRemoval();
            expect(ownerUseCases.unloadPluginCarryingLiveState.mock.calls).toEqual([['inst-a']]);
            expect(ownerUseCases.removeTrackStrip).toHaveBeenCalledTimes(1);
        });

        it('keeps the instances loaded while committed truth still holds the track', async () => {
            const track = hostedTrack('t1', ['inst-a']);
            commitTracksToDocument([track]);
            stageRemoval(track);

            const result = removeTrack('t1', { deferRuntimeEffects: true, suppressRemovedEvent: true });
            if (!result.removed) {
                throw new Error('Expected the track removal to be staged');
            }
            await result.finalizeRuntimeRemoval();

            expect(ownerUseCases.unloadPluginCarryingLiveState).not.toHaveBeenCalled();
        });

        it('rejects finalizeRuntimeRemoval with the unload failure and still tears the strip down', async () => {
            const track = hostedTrack('t1', ['inst-a']);
            stageRemoval(track);
            ownerUseCases.unloadPluginCarryingLiveState.mockRejectedValueOnce(new Error('host gone'));

            const result = removeTrack('t1', { deferRuntimeEffects: true, suppressRemovedEvent: true });
            if (!result.removed) {
                throw new Error('Expected the track removal to be staged');
            }

            await expect(result.finalizeRuntimeRemoval()).rejects.toThrow('host gone');
            expect(ownerUseCases.removeTrackStrip).toHaveBeenCalledWith('t1');
        });

        it('runs every effect again after a failed unload, and settles once that succeeds', async () => {
            const track = hostedTrack('t1', ['inst-a']);
            stageRemoval(track);
            ownerUseCases.unloadPluginCarryingLiveState.mockRejectedValueOnce(new Error('host gone'));

            const result = removeTrack('t1', { deferRuntimeEffects: true, suppressRemovedEvent: true });
            if (!result.removed) {
                throw new Error('Expected the track removal to be staged');
            }

            await expect(result.finalizeRuntimeRemoval()).rejects.toThrow('host gone');
            await expect(result.finalizeRuntimeRemoval()).resolves.toBeUndefined();

            expect(ownerUseCases.removeTrackStrip).toHaveBeenCalledTimes(2);
            expect(ownerUseCases.unloadPluginCarryingLiveState.mock.calls).toEqual([['inst-a'], ['inst-a']]);

            await result.finalizeRuntimeRemoval();
            expect(ownerUseCases.unloadPluginCarryingLiveState).toHaveBeenCalledTimes(2);
        });

        it('runs every effect again after a failed strip teardown', async () => {
            const track = hostedTrack('t1', ['inst-a']);
            stageRemoval(track);
            const failure = new Error('strip gone');
            ownerUseCases.removeTrackStrip.mockImplementationOnce(() => {
                throw failure;
            });

            const result = removeTrack('t1', { deferRuntimeEffects: true, suppressRemovedEvent: true });
            if (!result.removed) {
                throw new Error('Expected the track removal to be staged');
            }

            await expect(result.finalizeRuntimeRemoval()).rejects.toBe(failure);
            await expect(result.finalizeRuntimeRemoval()).resolves.toBeUndefined();

            expect(ownerUseCases.removeTrackStrip).toHaveBeenCalledTimes(2);
            expect(ownerUseCases.unloadPluginCarryingLiveState).toHaveBeenCalledTimes(2);
        });
    });

    it('should return early when track state is missing', () => {
        vi.mocked(getTrackState).mockReturnValue(null);

        removeTrack('t1');

        expect(mockEventBus.emit).not.toHaveBeenCalled();
    });

    it('should return early when track id is unknown', () => {
        vi.mocked(getTrackState).mockReturnValue({ tracks: [], selectedTrackId: null });
        vi.mocked(getTrackById).mockReturnValue(undefined);

        removeTrack('missing');

        expect(setTrackState).not.toHaveBeenCalled();
        expect(mockEventBus.emit).not.toHaveBeenCalled();
    });

    it('should remove track, clean related state, and emit track.removed', () => {
        const track = {
            id: 't1',
            name: 'One',
            kind: 'audio' as const,
            clips: [{ id: 'c1' }],
            outputId: 'master',
            devices: [],
            sends: [],
            alternatives: [
                { id: 'alt-active', name: 'Active', clips: [{ id: 'c1' }, { id: 'c2' }] },
                { id: 'alt-inactive', name: 'Inactive', clips: [{ id: 'c3' }, { id: 'c1' }] },
            ],
        };
        vi.mocked(getTrackState).mockReturnValue({
            tracks: [track as never],
            selectedTrackId: 't1',
        });
        vi.mocked(getTrackById).mockReturnValue(track as never);

        removeTrack('t1');

        expect(setTrackState).toHaveBeenCalled();
        expect(ownerUseCases.removeAutomationLanesForTrack).toHaveBeenCalledWith('t1');
        expect(ownerUseCases.removeMidiClipData).toHaveBeenCalledWith(['c1', 'c2', 'c3']);
        // Regression (#2108): a removed track's clips must not leave their gain
        // envelope / warp state orphaned behind their retired clip ids.
        expect(ownerUseCases.removeClipSatelliteData).toHaveBeenCalledWith(['c1', 'c2', 'c3']);
        expect(mockEventBus.emit).toHaveBeenCalledWith('track.removed', { trackId: 't1' });
        // The engine strip for the deleted track must be torn down, otherwise its
        // node keeps processing in the live graph (leaked node).
        expect(ownerUseCases.removeTrackStrip).toHaveBeenCalledWith('t1');
        expect(ownerUseCases.stopTrackInputMonitoring).toHaveBeenCalledWith('t1');
        expect(ownerUseCases.stopTrackInputMonitoring.mock.invocationCallOrder[0]).toBeLessThan(
            ownerUseCases.removeTrackStrip.mock.invocationCallOrder[0]!
        );
        expect(ownerUseCases.removeBusStrip).not.toHaveBeenCalled();
    });

    it('spares the data of a clip the active alternative stale copy names after it moved to another track (#6613)', () => {
        const trackA = {
            id: 'a',
            name: 'A',
            kind: 'midi' as const,
            clips: [{ id: 'kept', trackId: 'a' }],
            outputId: 'master',
            devices: [],
            sends: [],
            activeAlternativeId: 'alt-1',
            alternatives: [
                {
                    id: 'alt-1',
                    name: 'Active',
                    clips: [
                        { id: 'kept', trackId: 'a' },
                        { id: 'x', trackId: 'a' },
                    ],
                },
                { id: 'alt-2', name: 'Inactive', clips: [{ id: 'inactive', trackId: 'a' }] },
            ],
        };
        const trackB = {
            id: 'b',
            name: 'B',
            kind: 'midi' as const,
            clips: [{ id: 'x', trackId: 'b' }],
            outputId: 'master',
            devices: [],
            sends: [],
            activeAlternativeId: '',
            alternatives: [],
        };
        vi.mocked(getTrackState).mockReturnValue({
            tracks: [trackA as never, trackB as never],
            selectedTrackId: null,
        });
        vi.mocked(getTrackById).mockReturnValue(trackA as never);

        removeTrack('a');

        expect(ownerUseCases.removeMidiClipData).toHaveBeenCalledWith(['kept', 'inactive']);
        expect(ownerUseCases.removeClipSatelliteData).toHaveBeenCalledWith(['kept', 'inactive']);
    });

    it('can defer live-engine teardown until after the owning transaction commits', async () => {
        const track = {
            id: 't1',
            name: 'One',
            kind: 'audio' as const,
            clips: [],
            alternatives: [],
            outputId: 'master',
            devices: [],
            sends: [],
            parentId: null,
        };
        vi.mocked(getTrackState).mockReturnValue({
            tracks: [track as never],
            selectedTrackId: 't1',
        });
        vi.mocked(getTrackById).mockReturnValue(track as never);

        const result = removeTrack('t1', {
            deferRuntimeEffects: true,
            suppressRemovedEvent: true,
        });

        expect(setTrackState).toHaveBeenCalled();
        expect(ownerUseCases.removeTrackStrip).not.toHaveBeenCalled();
        expect(ownerUseCases.stopTrackInputMonitoring).not.toHaveBeenCalled();
        expect(mockEventBus.emit).not.toHaveBeenCalled();
        if (!result.removed) {
            throw new Error('Expected the track removal to be staged');
        }

        await result.finalizeRuntimeRemoval();

        expect(ownerUseCases.stopTrackInputMonitoring).toHaveBeenCalledWith('t1');
        expect(ownerUseCases.removeTrackStrip).toHaveBeenCalledWith('t1');
    });

    it('attempts dependent runtime reconciliation when strip teardown fails', async () => {
        const failure = new Error('strip teardown failed');
        const removed = {
            id: 'bus-a',
            name: 'Bus A',
            kind: 'bus' as const,
            clips: [],
            alternatives: [],
            outputId: 'master',
            devices: [],
            sends: [],
            parentId: null,
        };
        const dependent = {
            id: 'audio-1',
            name: 'Audio',
            kind: 'audio' as const,
            clips: [],
            outputId: 'bus-a',
            devices: [],
            sends: [],
        };
        vi.mocked(getTrackState).mockReturnValue({
            tracks: [removed, dependent] as never,
            selectedTrackId: null,
        });
        vi.mocked(getTrackById).mockReturnValue(removed as never);
        ownerUseCases.removeTrackStrip.mockImplementationOnce(() => {
            throw failure;
        });

        const result = removeTrack('bus-a', { deferRuntimeEffects: true, suppressRemovedEvent: true });
        if (!result.removed) {
            throw new Error('Expected the track removal to be staged');
        }

        await expect(result.finalizeRuntimeRemoval()).rejects.toBe(failure);

        expect(ownerUseCases.removeBusStrip).toHaveBeenCalledWith('bus-a');
        expect(ownerUseCases.setTrackOutput).toHaveBeenCalledWith('audio-1', 'master');
    });

    it('refreshes surviving Toaster siblings after removing a child stem', () => {
        const parent = {
            id: 'parent',
            kind: 'folder',
            clips: [],
            parentId: null,
            devices: [{ type: 'toaster' }],
            outputId: 'master',
            sends: [],
        };
        const removed = {
            id: 'stem-1',
            kind: 'audio',
            clips: [],
            alternatives: [],
            parentId: 'parent',
            devices: [],
            outputId: 'parent',
            sends: [],
        };
        const survivor = {
            id: 'stem-2',
            kind: 'audio',
            clips: [],
            parentId: 'parent',
            devices: [],
            outputId: 'parent',
            sends: [],
        };
        vi.mocked(getTrackState).mockReturnValue({
            tracks: [parent, removed, survivor] as never,
            selectedTrackId: null,
        });
        vi.mocked(getTrackById).mockReturnValue(removed as never);

        removeTrack('stem-1');

        expect(ownerUseCases.setTrackOutput).toHaveBeenCalledWith('stem-2', 'parent', {
            toasterParentTrackId: 'parent',
            padIndex: 0,
        });
        expect(vi.mocked(setTrackState).mock.invocationCallOrder[0]).toBeLessThan(
            ownerUseCases.setTrackOutput.mock.invocationCallOrder[0]!
        );
        expect(ownerUseCases.removeTrackStrip.mock.invocationCallOrder[0]).toBeLessThan(
            ownerUseCases.setTrackOutput.mock.invocationCallOrder[0]!
        );
    });

    it('should remove BOTH the engine bus strip and track strip when a bus track is deleted', () => {
        const bus = {
            id: 'bus-1',
            name: 'Reverb Bus',
            kind: 'bus' as const,
            clips: [],
            alternatives: [],
            outputId: 'master',
            devices: [],
            sends: [],
        };
        vi.mocked(getTrackState).mockReturnValue({
            tracks: [bus as never],
            selectedTrackId: null,
        });
        vi.mocked(getTrackById).mockReturnValue(bus as never);

        removeTrack('bus-1');

        expect(ownerUseCases.removeBusStrip).toHaveBeenCalledWith('bus-1');
        // A bus is live-strip eligible, so it also owns a TrackNode (devices,
        // sends/sidechains sourced from the bus). removeBusStrip only
        // disposes the BusNode — the TrackNode must be torn down too or it leaks.
        expect(ownerUseCases.removeTrackStrip).toHaveBeenCalledWith('bus-1');
        // Order is load-bearing: the TrackNode sweep (sends/sidechains keyed on
        // this id as SOURCE) must run before the BusNode disposal so dependent
        // connections are gone before the summing node is torn down.
        const trackStripOrder = ownerUseCases.removeTrackStrip.mock.invocationCallOrder[0]!;
        const busStripOrder = ownerUseCases.removeBusStrip.mock.invocationCallOrder[0]!;
        expect(trackStripOrder).toBeLessThan(busStripOrder);
        expect(mockEventBus.emit).toHaveBeenCalledWith('track.removed', { trackId: 'bus-1' });
    });

    it('refuses to remove the master track and leaves project and engine untouched', () => {
        const master = {
            id: 'master',
            name: 'Master',
            kind: 'master' as const,
            clips: [],
            outputId: 'hw_out',
            devices: [],
            sends: [],
        };
        vi.mocked(getTrackState).mockReturnValue({
            tracks: [master as never],
            selectedTrackId: 'master',
        });
        vi.mocked(getTrackById).mockReturnValue(master as never);

        const result = removeTrack('master');

        expect(result).toEqual({ removed: false });
        expect(setTrackState).not.toHaveBeenCalled();
        expect(ownerUseCases.removeTrackStrip).not.toHaveBeenCalled();
        expect(ownerUseCases.removeAutomationLanesForTrack).not.toHaveBeenCalled();
        expect(mockEventBus.emit).not.toHaveBeenCalled();
    });

    it('should not touch engine strips when a folder track is deleted', () => {
        const folder = {
            id: 'folder-1',
            name: 'Drums',
            kind: 'folder' as const,
            clips: [],
            alternatives: [],
            devices: [],
            outputId: 'master',
            sends: [],
        };
        vi.mocked(getTrackState).mockReturnValue({
            tracks: [folder as never],
            selectedTrackId: null,
        });
        vi.mocked(getTrackById).mockReturnValue(folder as never);

        removeTrack('folder-1');

        expect(ownerUseCases.removeTrackStrip).not.toHaveBeenCalled();
        expect(ownerUseCases.removeBusStrip).not.toHaveBeenCalled();
        expect(mockEventBus.emit).toHaveBeenCalledWith('track.removed', { trackId: 'folder-1' });
    });

    it('tears down a live engine strip when removing a folder track whose devices were already cleared', () => {
        const strippedFolder = {
            id: 'folder-1',
            name: 'Toaster Kit',
            kind: 'folder' as const,
            clips: [],
            alternatives: [],
            devices: [],
            outputId: 'master',
            sends: [],
        };
        vi.mocked(getTrackState).mockReturnValue({
            tracks: [strippedFolder as never],
            selectedTrackId: null,
        });
        vi.mocked(getTrackById).mockReturnValue(strippedFolder as never);
        ownerUseCases.getTrackStrip.mockReturnValue({ trackId: 'folder-1' });

        removeTrack('folder-1');

        expect(ownerUseCases.getTrackStrip).toHaveBeenCalledWith('folder-1');
        expect(ownerUseCases.removeTrackStrip).toHaveBeenCalledWith('folder-1');
        expect(ownerUseCases.removeBusStrip).not.toHaveBeenCalled();
    });

    it('should remove the engine track strip when a Toaster folder is deleted', () => {
        const toasterFolder = {
            id: 'toaster-1',
            name: 'Toaster',
            kind: 'folder' as const,
            clips: [],
            alternatives: [],
            devices: [{ id: 'toaster-device', type: 'toaster' }],
            outputId: 'master',
            sends: [],
        };
        vi.mocked(getTrackState).mockReturnValue({
            tracks: [toasterFolder as never],
            selectedTrackId: null,
        });
        vi.mocked(getTrackById).mockReturnValue(toasterFolder as never);

        removeTrack('toaster-1');

        expect(ownerUseCases.removeTrackStrip).toHaveBeenCalledWith('toaster-1');
        expect(ownerUseCases.removeBusStrip).not.toHaveBeenCalled();
    });

    it('should clean active clip MIDI for a track without alternatives', () => {
        const track = {
            id: 'legacy-track',
            name: 'Legacy',
            kind: 'midi' as const,
            clips: [{ id: 'legacy-clip' }],
            alternatives: [],
            outputId: 'master',
            devices: [],
            sends: [],
        };
        vi.mocked(getTrackState).mockReturnValue({
            tracks: [track as never],
            selectedTrackId: null,
        });
        vi.mocked(getTrackById).mockReturnValue(track as never);

        removeTrack('legacy-track');

        expect(ownerUseCases.removeMidiClipData).toHaveBeenCalledWith(['legacy-clip']);
        expect(mockEventBus.emit).toHaveBeenCalledWith('track.removed', { trackId: 'legacy-track' });
    });

    it('removes sidechain routes that reference the removed track as source or target', () => {
        const track = {
            id: 't1',
            name: 'One',
            kind: 'audio' as const,
            clips: [],
            alternatives: [],
            outputId: 'master',
            devices: [],
            sends: [],
        };
        vi.mocked(getTrackState).mockReturnValue({
            tracks: [track as never],
            selectedTrackId: null,
        });
        vi.mocked(getTrackById).mockReturnValue(track as never);
        // A route where t1 is the source, a route where t1 is the target, and a
        // route referencing an unrelated track (must survive).
        ownerUseCases.getAllSidechainRoutes.mockReturnValue([
            { id: 'r1', sourceTrackId: 't1', targetTrackId: 'other' },
            { id: 'r2', sourceTrackId: 'other', targetTrackId: 't1' },
            { id: 'r3', sourceTrackId: 'other-a', targetTrackId: 'other-b' },
        ]);

        removeTrack('t1');

        // Only the two routes referencing t1 are torn down; the unrelated one survives.
        expect(ownerUseCases.removeSidechainRoute).toHaveBeenCalledWith('r1', { deferRuntimeEffect: true });
        expect(ownerUseCases.removeSidechainRoute).toHaveBeenCalledWith('r2', { deferRuntimeEffect: true });
        expect(ownerUseCases.removeSidechainRoute).not.toHaveBeenCalledWith('r3');
    });
    // FX-6: deleting a bus used to leave every dependent's `outputId` and every
    // send pointing at an id no track owns. The engine then resolved that dead
    // id through `getDefaultDestination`'s fallback and silently reseated the
    // track on master at full level.
    describe('bus-removal reconciliation (FX-6)', () => {
        const busB = {
            id: 'busB',
            name: 'B',
            kind: 'bus' as const,
            clips: [],
            alternatives: [],
            outputId: 'master',
            devices: [],
            sends: [],
        };
        const busA = {
            id: 'busA',
            name: 'A',
            kind: 'bus' as const,
            clips: [],
            alternatives: [],
            outputId: 'busB',
            devices: [],
            sends: [],
        };

        function readReconciledTracks(): { id: string; outputId: string; sends: { busId: string }[] }[] {
            const call = vi.mocked(setTrackState).mock.calls[0];
            if (!call) {
                throw new Error('expected setTrackState to have been called');
            }
            return (call[0] as { tracks: { id: string; outputId: string; sends: { busId: string }[] }[] }).tracks;
        }

        it('repoints a dependent output to the removed bus own destination', () => {
            // audio-1 → busA → busB. Deleting busA must leave audio-1 → busB:
            // that is where its signal already flowed, so busB's processing and
            // trim are preserved. Falling back to master would bypass both.
            const dependent = {
                id: 'audio-1',
                name: 'Kick',
                kind: 'audio' as const,
                clips: [],
                outputId: 'busA',
                devices: [],
                sends: [],
            };
            vi.mocked(getTrackState).mockReturnValue({
                tracks: [busA, busB, dependent] as never,
                selectedTrackId: null,
            });
            vi.mocked(getTrackById).mockReturnValue(busA as never);

            removeTrack('busA');

            const tracks = readReconciledTracks();
            expect(tracks.find((track) => track.id === 'audio-1')?.outputId).toBe('busB');
            // The live graph must agree with project truth, not fall to hw_out.
            expect(ownerUseCases.setTrackOutput).toHaveBeenCalledWith('audio-1', 'busB');
        });

        it('drops sends that targeted the removed bus instead of leaving them dangling', () => {
            const dependent = {
                id: 'audio-1',
                name: 'Kick',
                kind: 'audio' as const,
                clips: [],
                outputId: 'master',
                devices: [],
                sends: [
                    { busId: 'busA', level: 0.5, preFader: false },
                    { busId: 'busB', level: 0.25, preFader: true },
                ],
            };
            vi.mocked(getTrackState).mockReturnValue({
                tracks: [busA, busB, dependent] as never,
                selectedTrackId: null,
            });
            vi.mocked(getTrackById).mockReturnValue(busA as never);

            removeTrack('busA');

            const tracks = readReconciledTracks();
            expect(tracks.find((track) => track.id === 'audio-1')?.sends).toEqual([
                { busId: 'busB', level: 0.25, preFader: true },
            ]);
        });

        it('falls back to master when the removed bus own output is also gone', () => {
            const orphanBus = {
                id: 'busA',
                name: 'A',
                kind: 'bus' as const,
                clips: [],
                alternatives: [],
                outputId: 'deleted-earlier',
                devices: [],
                sends: [],
            };
            const dependent = {
                id: 'audio-1',
                name: 'Kick',
                kind: 'audio' as const,
                clips: [],
                outputId: 'busA',
                devices: [],
                sends: [],
            };
            vi.mocked(getTrackState).mockReturnValue({
                tracks: [orphanBus, dependent] as never,
                selectedTrackId: null,
            });
            vi.mocked(getTrackById).mockReturnValue(orphanBus as never);

            removeTrack('busA');

            const tracks = readReconciledTracks();
            expect(tracks.find((track) => track.id === 'audio-1')?.outputId).toBe('master');
        });

        it('leaves tracks that never referenced the removed bus untouched', () => {
            const unrelated = {
                id: 'audio-2',
                name: 'Bass',
                kind: 'audio' as const,
                clips: [],
                outputId: 'busB',
                devices: [],
                sends: [{ busId: 'busB', level: 0.4, preFader: false }],
            };
            vi.mocked(getTrackState).mockReturnValue({
                tracks: [busA, busB, unrelated] as never,
                selectedTrackId: null,
            });
            vi.mocked(getTrackById).mockReturnValue(busA as never);

            removeTrack('busA');

            const tracks = readReconciledTracks();
            const survivor = tracks.find((track) => track.id === 'audio-2');
            expect(survivor?.outputId).toBe('busB');
            expect(survivor?.sends).toEqual([{ busId: 'busB', level: 0.4, preFader: false }]);
            expect(ownerUseCases.setTrackOutput).not.toHaveBeenCalledWith('audio-2', expect.anything());
        });

        // FX-6 must not violate the FX-2 invariant. Stored and imported projects
        // can already carry a cycle — nothing guarded these writes before this
        // fix, and `hydrateArrangementTracks` / DAWproject import still do not
        // validate. Inheriting the removed track's destination blindly can then
        // hand a survivor an edge that closes a loop, and a Web Audio cycle with
        // no DelayNode is silently muted: deleting a bus to *fix* a broken loop
        // would produce total silence.
        describe('reconciliation never closes a cycle', () => {
            it('does not repoint a dependent onto itself when the removed bus fed it back', () => {
                // Kick → busA → Kick. Inheriting busA's destination verbatim
                // would write Kick.outputId = Kick.
                const kick = {
                    id: 'kick',
                    name: 'Kick',
                    kind: 'audio' as const,
                    clips: [],
                    outputId: 'busA',
                    devices: [],
                    sends: [],
                };
                const loopedBus = {
                    id: 'busA',
                    name: 'A',
                    kind: 'bus' as const,
                    clips: [],
                    alternatives: [],
                    outputId: 'kick',
                    devices: [],
                    sends: [],
                };
                vi.mocked(getTrackState).mockReturnValue({
                    tracks: [kick, loopedBus] as never,
                    selectedTrackId: null,
                });
                vi.mocked(getTrackById).mockReturnValue(loopedBus as never);

                removeTrack('busA');

                const tracks = readReconciledTracks();
                const survivor = tracks.find((track) => track.id === 'kick');
                expect(survivor?.outputId).not.toBe('kick');
                expect(survivor?.outputId).toBe('master');
                expect(ownerUseCases.setTrackOutput).toHaveBeenCalledWith('kick', 'master');
            });

            it('does not relocate a pre-existing cycle onto the survivors', () => {
                // busA → busB → busC → busA. Removing busB must not leave
                // busA → busC while busC still routes back to busA.
                const busA = {
                    id: 'busA',
                    name: 'A',
                    kind: 'bus' as const,
                    clips: [],
                    alternatives: [],
                    outputId: 'busB',
                    devices: [],
                    sends: [],
                };
                const busB = {
                    id: 'busB',
                    name: 'B',
                    kind: 'bus' as const,
                    clips: [],
                    alternatives: [],
                    outputId: 'busC',
                    devices: [],
                    sends: [],
                };
                const busC = {
                    id: 'busC',
                    name: 'C',
                    kind: 'bus' as const,
                    clips: [],
                    alternatives: [],
                    outputId: 'busA',
                    devices: [],
                    sends: [],
                };
                vi.mocked(getTrackState).mockReturnValue({
                    tracks: [busA, busB, busC] as never,
                    selectedTrackId: null,
                });
                vi.mocked(getTrackById).mockReturnValue(busB as never);

                removeTrack('busB');

                const tracks = readReconciledTracks();
                const survivorA = tracks.find((track) => track.id === 'busA');
                // busC still outputs to busA, so inheriting busC would close a loop.
                expect(survivorA?.outputId).not.toBe('busC');
                expect(survivorA?.outputId).toBe('master');
                expect(tracks.find((track) => track.id === 'busC')?.outputId).toBe('busA');
            });

            it('still inherits the removed destination when doing so stays acyclic', () => {
                // The guard must not make every removal fall back to master.
                const busB = {
                    id: 'busB',
                    name: 'B',
                    kind: 'bus' as const,
                    clips: [],
                    outputId: 'master',
                    devices: [],
                    sends: [],
                };
                const busA = {
                    id: 'busA',
                    name: 'A',
                    kind: 'bus' as const,
                    clips: [],
                    alternatives: [],
                    outputId: 'busB',
                    devices: [],
                    sends: [],
                };
                const dependent = {
                    id: 'audio-1',
                    name: 'Kick',
                    kind: 'audio' as const,
                    clips: [],
                    outputId: 'busA',
                    devices: [],
                    sends: [],
                };
                vi.mocked(getTrackState).mockReturnValue({
                    tracks: [busA, busB, dependent] as never,
                    selectedTrackId: null,
                });
                vi.mocked(getTrackById).mockReturnValue(busA as never);

                removeTrack('busA');

                expect(readReconciledTracks().find((track) => track.id === 'audio-1')?.outputId).toBe('busB');
            });
        });
    });
});
