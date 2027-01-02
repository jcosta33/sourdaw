import { beforeEach, describe, expect, it, vi } from 'vitest';

import { addSidechainRouteSnapshot } from '../addSidechainRouteSnapshot';
import { removeSidechainRouteSnapshot } from '../removeSidechainRouteSnapshot';

const mocks = vi.hoisted(() => ({
    tracks: [] as Array<{
        id: string;
        kind: string;
        devices: Array<{ id: string; type: string; externalPluginId?: string }>;
        outputId?: string;
        sends?: Array<{ busId: string }>;
    }>,
    wireSidechainRoute: vi.fn(),
    unwireSidechainRoute: vi.fn(),
    storeSet: vi.fn((next: unknown) => {
        mockStoreValue.value = next;
    }),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        ...actual,
        getTrackEligibility: vi.fn(() => ({ acceptsRoutingEndpoint: true })),
        trackStore: {
            get value() {
                return { tracks: mocks.tracks };
            },
        },
    };
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        wireSidechainRoute: mocks.wireSidechainRoute,
        unwireSidechainRoute: mocks.unwireSidechainRoute,
    };
});

let mockStoreValue: { value: unknown } = { value: null };

vi.mock('../../../stores/sidechainStore', () => ({
    sidechainStore: {
        get value() {
            return mockStoreValue.value;
        },
        set: mocks.storeSet,
    },
}));

const route = {
    id: 'route-1',
    sourceTrackId: 'source',
    targetTrackId: 'target',
    targetDeviceId: 'sidechain-device',
    targetParameterId: 'threshold',
    gain: 0.75,
    tap: 'pre-fader' as const,
};

const savedDetectorRoute = {
    id: 'saved-detector-route',
    sourceTrackId: 'source',
    targetTrackId: 'target',
    targetDeviceId: 'detector-device',
    clapDetector: {
        pluginId: 'harness-fx-clap',
        descriptorId: 'com.sourdaw.harness-fx.detector',
        sourceChannel: 'right' as const,
        portId: 47,
    },
};

const savedVst3DetectorRoute = {
    id: 'saved-vst3-detector-route',
    sourceTrackId: 'source',
    targetTrackId: 'target',
    targetDeviceId: 'vst3-detector-device',
    vst3Detector: {
        pluginId: 'harness-fx-vst3',
        descriptorId: '5D0AF0E54A7C4F1B9C3E2B617E0DF4B5',
        sourceChannel: 'right' as const,
        portName: 'Key B',
    },
};

describe('sidechain route action use cases', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.tracks = [
            { id: 'source', kind: 'audio', devices: [] },
            {
                id: 'target',
                kind: 'audio',
                devices: [{ id: 'sidechain-device', type: 'builtin-sidechain-compressor' }],
            },
        ];
        mockStoreValue.value = { routes: [] };
    });

    it('writes the exact caller-owned route and wires only after commit', async () => {
        const result = addSidechainRouteSnapshot(route);

        expect(result.status).toBe('written');
        expect(mocks.storeSet).toHaveBeenCalledWith({ routes: [route] });
        expect(mocks.wireSidechainRoute).not.toHaveBeenCalled();

        await result.afterCommit?.();
        await result.afterCommit?.();

        expect(mocks.wireSidechainRoute).toHaveBeenCalledWith('source', 'target', 'sidechain-device', 'pre-fader');
        expect(mocks.wireSidechainRoute).toHaveBeenCalledTimes(1);
    });

    it('reconciles durable truth after an add instead of blindly wiring the attempted route', async () => {
        const result = addSidechainRouteSnapshot(route);
        mockStoreValue.value = { routes: [] };

        await result.afterCommit?.();

        expect(mocks.unwireSidechainRoute).toHaveBeenCalledWith('source', 'sidechain-device');
        expect(mocks.wireSidechainRoute).not.toHaveBeenCalled();
    });

    it('rejects a device not owned by the destination with the exact supported type', () => {
        mocks.tracks[1]!.devices = [{ id: 'sidechain-device', type: 'sidechain-compressor-proxy' }];

        const result = addSidechainRouteSnapshot(route);

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.storeSet).not.toHaveBeenCalled();
    });

    it('rejects a route whose source endpoint is absent', () => {
        mocks.tracks = [mocks.tracks[1]!];

        const result = addSidechainRouteSnapshot(route);

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.storeSet).not.toHaveBeenCalled();
    });

    it('rejects duplicate source and device keys without mutating durable truth', () => {
        mockStoreValue.value = { routes: [{ ...route, id: 'other-route' }] };

        const result = addSidechainRouteSnapshot(route);

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.storeSet).not.toHaveBeenCalled();
    });

    it('rejects route ID collisions with a different snapshot', () => {
        mockStoreValue.value = { routes: [{ ...route, targetParameterId: 'ratio' }] };

        const result = addSidechainRouteSnapshot(route);

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.storeSet).not.toHaveBeenCalled();
    });

    it('does not write when durable sidechain truth is unavailable', () => {
        mockStoreValue.value = null;

        const result = addSidechainRouteSnapshot(route);

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.storeSet).not.toHaveBeenCalled();
    });

    it('rejects a route that would close a routing cycle', () => {
        const targetTrack = mocks.tracks[1]!;
        targetTrack.outputId = 'source';

        const result = addSidechainRouteSnapshot(route);

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.storeSet).not.toHaveBeenCalled();
    });

    it('rejects a self-route before consulting graph topology', () => {
        const result = addSidechainRouteSnapshot({
            ...route,
            sourceTrackId: 'target',
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.storeSet).not.toHaveBeenCalled();
    });

    it('reconciles an ambiguous add from durable truth by unwiring a rolled-back route', async () => {
        const result = addSidechainRouteSnapshot(route);
        mockStoreValue.value = { routes: [] };

        await result.afterAmbiguousCommit?.();
        await result.afterAmbiguousCommit?.();

        expect(mocks.unwireSidechainRoute).toHaveBeenCalledWith('source', 'sidechain-device');
        expect(mocks.unwireSidechainRoute).toHaveBeenCalledTimes(1);
        expect(mocks.wireSidechainRoute).not.toHaveBeenCalled();
    });

    it('removes only the exact matching route and unwires only after commit', async () => {
        mockStoreValue.value = { routes: [route] };

        const result = removeSidechainRouteSnapshot(route);

        expect(result.status).toBe('written');
        expect(mocks.storeSet).toHaveBeenCalledWith({ routes: [] });
        expect(mocks.unwireSidechainRoute).not.toHaveBeenCalled();

        await result.afterCommit?.();
        await result.afterCommit?.();

        expect(mocks.unwireSidechainRoute).toHaveBeenCalledWith('source', 'sidechain-device');
        expect(mocks.unwireSidechainRoute).toHaveBeenCalledTimes(1);
    });

    it('reconciles durable truth after a removal instead of blindly unwiring the attempted route', async () => {
        mockStoreValue.value = { routes: [route] };
        const result = removeSidechainRouteSnapshot(route);
        mockStoreValue.value = { routes: [route] };

        await result.afterCommit?.();

        expect(mocks.unwireSidechainRoute).toHaveBeenCalledWith('source', 'sidechain-device');
        expect(mocks.wireSidechainRoute).toHaveBeenCalledWith('source', 'target', 'sidechain-device', 'pre-fader');
    });

    it('rejects stale removal snapshots', () => {
        mockStoreValue.value = { routes: [{ ...route, gain: 1 }] };

        const result = removeSidechainRouteSnapshot(route);

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.storeSet).not.toHaveBeenCalled();
    });

    it('removes an exact orphaned route after destination-device ownership is lost', () => {
        mocks.tracks[1]!.devices = [{ id: 'sidechain-device', type: 'sidechain-compressor-proxy' }];
        mockStoreValue.value = { routes: [route] };

        const result = removeSidechainRouteSnapshot(route);

        expect(result.status).toBe('written');
        expect(mocks.storeSet).toHaveBeenCalledWith({ routes: [] });
    });

    it('reconciles an ambiguous removal by rewiring a route still present in durable truth', async () => {
        mockStoreValue.value = { routes: [route] };
        const result = removeSidechainRouteSnapshot(route);
        mockStoreValue.value = { routes: [route] };

        await result.afterAmbiguousCommit?.();
        await result.afterAmbiguousCommit?.();

        expect(mocks.unwireSidechainRoute).toHaveBeenCalledWith('source', 'sidechain-device');
        expect(mocks.wireSidechainRoute).toHaveBeenCalledWith('source', 'target', 'sidechain-device', 'pre-fader');
        expect(mocks.wireSidechainRoute).toHaveBeenCalledTimes(1);
    });

    it('rejects an invalid tap value on addSidechainRouteSnapshot', () => {
        const invalidTap = { ...route, tap: 'bogus' } as unknown as Parameters<typeof addSidechainRouteSnapshot>[0];
        expect(addSidechainRouteSnapshot(invalidTap)).toEqual({ status: 'conflict' });
        expect(mocks.storeSet).not.toHaveBeenCalled();
    });

    it('accepts a saved CLAP detector route keyed by an audio track', () => {
        mocks.tracks = [
            { id: 'source', kind: 'audio', devices: [] },
            {
                id: 'target',
                kind: 'audio',
                devices: [{ id: 'detector-device', type: 'external-plugin', externalPluginId: 'harness-fx-clap' }],
            },
        ];
        mockStoreValue.value = { routes: [] };

        const result = addSidechainRouteSnapshot(savedDetectorRoute);

        expect(result.status).toBe('written');
        expect(mockStoreValue.value).toMatchObject({ clapDetectorRoute: savedDetectorRoute });
    });

    it('rejects a saved CLAP detector route keyed by a MIDI track or a bus', () => {
        for (const kind of ['midi', 'bus'] as const) {
            mocks.tracks = [
                { id: 'source', kind, devices: [] },
                {
                    id: 'target',
                    kind: 'audio',
                    devices: [{ id: 'detector-device', type: 'external-plugin', externalPluginId: 'harness-fx-clap' }],
                },
            ];
            mockStoreValue.value = { routes: [] };

            const result = addSidechainRouteSnapshot(savedDetectorRoute);

            expect(result.status).toBe('conflict');
            expect(mockStoreValue.value).toEqual({ routes: [] });
        }
    });

    it('persists and removes a saved VST3 detector route keyed by an audio track', () => {
        mocks.tracks = [
            { id: 'source', kind: 'audio', devices: [] },
            {
                id: 'target',
                kind: 'audio',
                devices: [{ id: 'vst3-detector-device', type: 'external-plugin', externalPluginId: 'harness-fx-vst3' }],
            },
        ];
        mockStoreValue.value = { routes: [] };

        expect(addSidechainRouteSnapshot(savedVst3DetectorRoute)).toEqual({ status: 'written' });
        expect(mockStoreValue.value).toEqual({ routes: [], vst3DetectorRoute: savedVst3DetectorRoute });

        expect(removeSidechainRouteSnapshot(savedVst3DetectorRoute)).toEqual({ status: 'written' });
        expect(mockStoreValue.value).toEqual({ routes: [] });
    });

    it('rejects a saved VST3 detector route when a CLAP detector route exists, closes a cycle, or has empty portName', () => {
        mocks.tracks = [
            { id: 'source', kind: 'audio', devices: [] },
            {
                id: 'target',
                kind: 'audio',
                devices: [{ id: 'vst3-detector-device', type: 'external-plugin', externalPluginId: 'harness-fx-vst3' }],
            },
        ];
        mockStoreValue.value = { routes: [], clapDetectorRoute: savedDetectorRoute };
        expect(addSidechainRouteSnapshot(savedVst3DetectorRoute)).toEqual({ status: 'conflict' });
        expect(mockStoreValue.value).toEqual({ routes: [], clapDetectorRoute: savedDetectorRoute });

        mockStoreValue.value = { routes: [] };
        mocks.tracks[1]!.outputId = 'source';
        expect(addSidechainRouteSnapshot(savedVst3DetectorRoute)).toEqual({ status: 'conflict' });
        expect(mockStoreValue.value).toEqual({ routes: [] });

        mocks.tracks[1]!.outputId = undefined;
        const emptyPortRoute = {
            ...savedVst3DetectorRoute,
            vst3Detector: { ...savedVst3DetectorRoute.vst3Detector, portName: '' },
        };
        expect(addSidechainRouteSnapshot(emptyPortRoute)).toEqual({ status: 'conflict' });
        expect(mockStoreValue.value).toEqual({ routes: [] });
    });
});
