import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, normalizeTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    agentProjectInspectionPort,
    createCrdtDoc,
    hasCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { initPluginStateDirtyTracking } from '#/modules/Project/useCases';
import { bytesToBase64 } from '#/utils/base64';

import { externalPluginParameterStore } from '../../../stores/externalPluginParameterStore';
import { activateExternalPlugin } from '../activateExternalPlugin';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';

const bridge = vi.hoisted(() => ({
    listeners: new Map<string, (event: unknown) => void>(),
    load: vi.fn(),
    restore: vi.fn(),
    read: vi.fn(),
}));

vi.mock('#/utils/desktopBridge', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/utils/desktopBridge')>()),
    isDesktopRuntime: () => true,
    desktopListen: (name: string, handler: (event: unknown) => void) => {
        bridge.listeners.set(name, handler);
        return Promise.resolve(() => bridge.listeners.delete(name));
    },
}));
vi.mock('../../../repositories/pluginBridge/loadPlugin', () => ({ loadPlugin: bridge.load }));
vi.mock('../../../repositories/pluginBridge/setPluginState', () => ({ setPluginState: bridge.restore }));
vi.mock('../../../repositories/pluginBridge/getPluginState', () => ({ getPluginState: bridge.read }));

const trackId = 'diagnostic-track';
const instanceId = 'diagnostic-instance';
const stateChunk = bytesToBase64(new TextEncoder().encode('saved-plugin-state'));

registerSupportingServicePorts();

describe('hosted editor gesture undo', () => {
    let stopProjection: (() => void) | undefined;
    let stopDirtyTracking: (() => void) | undefined;

    beforeEach(() => {
        Container.clear();
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('hosted editor undo diagnostic');
        if (hasCrdtDoc('root')) removeCrdtDoc('root');
        createCrdtDoc('root');
        registerProjectSlotProjections();
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        clearLoadedExternalPlugins();
        bridge.listeners.clear();
        bridge.load.mockReset();
        bridge.restore.mockReset();
        bridge.read.mockReset();
        bridge.load.mockResolvedValue({
            instance_id: instanceId,
            plugin_id: 'diagnostic-plugin',
            name: 'Diagnostic',
            parameters: [
                {
                    id: 4,
                    name: 'Level',
                    value: 0.2,
                    default_value: 0.2,
                    min_value: 0,
                    max_value: 1,
                    unit: null,
                    is_automatable: true,
                    display_text: null,
                    step_count: 0,
                    is_list: false,
                    is_read_only: false,
                },
            ],
            is_active: true,
            latency_samples: 0,
            latency_ms: 0,
            tail_samples: 0,
            tail_sequence: 0,
            engine_plugin_id: 1,
        });
        bridge.restore.mockResolvedValue(undefined);
        bridge.read.mockResolvedValue(new TextEncoder().encode('saved-plugin-state'));
        agentProjectInspectionPort.setProvider(() => ({
            audioGraphValid: true,
            projectInvariantsValid: true,
            targetFingerprints: {},
        }));
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            initialized: true,
            loading: false,
            dirty: false,
            projectId: 'cccccccc-cccc-8ccc-8ccc-cccccccccccc',
        });
        trackStore.set({
            tracks: [
                normalizeTrack({
                    id: trackId,
                    name: 'Before',
                    kind: 'audio',
                    devices: [
                        {
                            id: 'diagnostic-device',
                            name: 'Diagnostic',
                            type: 'external-plugin',
                            bypassed: false,
                            parameterValues: {},
                            externalPluginId: 'diagnostic-plugin',
                            externalInstanceId: instanceId,
                            externalStateChunk: stateChunk,
                        },
                    ],
                }),
            ],
            selectedTrackId: trackId,
        });
        flushAutomergeStorageWrites();
        stopProjection = setupProjectionBridge();
        stopDirtyTracking = initPluginStateDirtyTracking();
    });

    afterEach(() => {
        stopDirtyTracking?.();
        stopProjection?.();
        clearUndoHistory();
        clearHandlerRegistry();
        clearLoadedExternalPlugins();
        if (hasCrdtDoc('root')) removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it('undoes a bracketed editor ride before the preceding track rename', async () => {
        await expect(
            activateExternalPlugin({ pluginId: 'diagnostic-plugin', pluginName: 'Diagnostic', instanceId, stateChunk })
        ).resolves.toEqual({ status: 'active' });
        await vi.waitFor(() => expect(bridge.listeners.has('plugin-parameter-events')).toBe(true));
        expect(externalPluginParameterStore.value?.byInstanceId[instanceId]?.parameters[0]?.value).toBe(0.2);
        await executeAppAction({ type: 'renameTrack', payload: { trackId, name: 'Renamed' } });
        expect(trackStore.value?.tracks[0]?.name).toBe('Renamed');
        expect(undoStore.value?.past).toHaveLength(1);
        projectStore.update((current) => ({ ...current!, dirty: false }));
        const listener = bridge.listeners.get('plugin-parameter-events');
        if (!listener) throw new Error('Expected native parameter listener');
        listener({
            payload: {
                instance_id: instanceId,
                events: [
                    { param_id: 4, kind: 'gesture_begin' },
                    { param_id: 4, kind: 'value', value: 0.45 },
                    { param_id: 4, kind: 'value', value: 0.75 },
                    { param_id: 4, kind: 'gesture_end' },
                ],
            },
        });
        expect(externalPluginParameterStore.value?.byInstanceId[instanceId]?.parameters[0]?.value).toBe(0.75);
        expect(projectStore.value?.dirty).toBe(true);
        expect(trackStore.value?.tracks[0]?.devices[0]?.externalStateChunk).toBe(stateChunk);
        await undo();
        expect({
            name: trackStore.value?.tracks[0]?.name,
            value: externalPluginParameterStore.value?.byInstanceId[instanceId]?.parameters[0]?.value,
        }).toEqual({ name: 'Renamed', value: 0.2 });
    });
});
