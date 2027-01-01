import { beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '../../../stores/trackStore';
import { normalizeTrack } from '../../normalizeTrack';
import { reconcileExternalPluginStatesFromProject } from '../reconcileExternalPluginStatesFromProject';

const mocks = vi.hoisted(() => ({
    reconcileExternalPluginState:
        vi.fn<
            (input: {
                instanceId: string;
                pluginId: string;
                pluginName?: string;
                stateChunk: string;
                isCurrentStateChunk?: () => boolean;
            }) => Promise<string>
        >(),
}));

vi.mock('#/modules/PluginHost/useCases', () => ({
    captureExternalPluginAttachment: () => null,
    reconcileExternalPluginState: mocks.reconcileExternalPluginState,
}));

function setDevices(devices: Parameters<typeof normalizeTrack>[0]['devices']): void {
    trackStore.set({
        tracks: [
            normalizeTrack({
                id: 'track-1',
                name: 'Synth',
                kind: 'audio',
                devices,
            }),
        ],
        selectedTrackId: 'track-1',
    });
}

describe('reconcileExternalPluginStatesFromProject', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.reconcileExternalPluginState.mockResolvedValue('already-current');
        trackStore.set({ tracks: [], selectedTrackId: null });
    });

    it('does nothing when trackStore is unset', () => {
        trackStore.set(null);

        reconcileExternalPluginStatesFromProject();

        expect(mocks.reconcileExternalPluginState).not.toHaveBeenCalled();
    });

    it('skips non-external devices and external devices missing instance or plugin ids', () => {
        setDevices([
            { id: 'builtin-1', name: 'Synth', type: 'builtin-synth', bypassed: false, parameterValues: {} },
            {
                id: 'ext-no-inst',
                name: 'NoInst',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'serum',
                externalStateChunk: 'abc',
            },
            {
                id: 'ext-no-plugin',
                name: 'NoPlugin',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalInstanceId: 'inst-1',
                externalStateChunk: 'abc',
            },
        ]);

        reconcileExternalPluginStatesFromProject();

        expect(mocks.reconcileExternalPluginState).not.toHaveBeenCalled();
    });

    it('reconciles active external devices and verifies chunk currency dynamically', () => {
        setDevices([
            {
                id: 'ext-1',
                name: 'Serum',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'serum',
                externalInstanceId: 'inst-1',
                externalStateChunk: 'chunk-s1',
            },
        ]);

        reconcileExternalPluginStatesFromProject();

        expect(mocks.reconcileExternalPluginState).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                instanceId: 'inst-1',
                pluginId: 'serum',
                pluginName: 'Serum',
                stateChunk: 'chunk-s1',
                isCurrentStateChunk: expect.any(Function),
            })
        );

        const isCurrent = mocks.reconcileExternalPluginState.mock.calls[0]![0].isCurrentStateChunk!;
        expect(isCurrent()).toBe(true);

        setDevices([
            {
                id: 'ext-1',
                name: 'Serum',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'serum',
                externalInstanceId: 'inst-1',
                externalStateChunk: 'chunk-s2',
            },
        ]);
        expect(isCurrent()).toBe(false);

        setDevices([
            {
                id: 'ext-1',
                name: 'Serum',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'serum',
                externalInstanceId: 'inst-2',
                externalStateChunk: 'chunk-s1',
            },
        ]);
        expect(isCurrent()).toBe(false);

        setDevices([]);
        expect(isCurrent()).toBe(false);
    });

    it('passes empty string when externalStateChunk is cleared so stale notices can retract', () => {
        setDevices([
            {
                id: 'ext-1',
                name: 'Serum',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'serum',
                externalInstanceId: 'inst-1',
            },
        ]);

        reconcileExternalPluginStatesFromProject();

        expect(mocks.reconcileExternalPluginState).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                instanceId: 'inst-1',
                pluginId: 'serum',
                pluginName: 'Serum',
                stateChunk: '',
                isCurrentStateChunk: expect.any(Function),
            })
        );

        const isCurrent = mocks.reconcileExternalPluginState.mock.calls[0]![0].isCurrentStateChunk!;
        expect(isCurrent()).toBe(true);

        setDevices([
            {
                id: 'ext-1',
                name: 'Serum',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'serum',
                externalInstanceId: 'inst-1',
                externalStateChunk: 'chunk-s1',
            },
        ]);
        expect(isCurrent()).toBe(false);
    });
});
