import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { registerDeviceStateCopiers } from '#/app/registerDeviceStateCopiers';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createLocalStorage } from '#/infra/store/storage/createLocalStorage';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    isAppActionConflictError,
    productionBriefAdmissionPort,
    redo,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import {
    holdsKeyedYeastRack,
    readAllYeastRacks,
    readStoredYeastRack,
    readYeastRack,
    setActiveYeastDevice,
    yeastStore,
} from '#/modules/Yeast/stores';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { createTrack } from '../../../models/Track';
import { storage } from '../../../repositories/trackTemplate/helpers';
import { trackStore } from '../../../stores/trackStore';
import { setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { getTrackTemplates } from '../../../useCases/getTrackTemplates';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { trackTemplateCache } from '../../../useCases/trackTemplate';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getAudioContext: vi.fn(() => ({ currentTime: 0, sampleRate: 48000 })),
    getAudioDevices: vi.fn(() => Promise.resolve([])),
    getTrackAnalyser: vi.fn(() => null),
    getMasterAnalyser: vi.fn(() => null),
    createTrackStrip: vi.fn(),
    initializeTrackStripFromSnapshot: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    removeTrackStrip: vi.fn(),
    updateDeviceParam: vi.fn(),
    setTrackGain: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackSolo: vi.fn(),
    setTrackSoloGate: vi.fn(),
}));

describe('track templates with Yeast', () => {
    let stopProjectionBridge: () => void;

    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        initInputMonitoringProjectAccess();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('yeast track template integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
        storage.clear();
        trackTemplateCache.templates = null;
        undoHistoryStore.set({ past: [], future: [] });
        const track = createTrack({
            id: 'source',
            initialAlternativeId: 'source-alt',
            name: 'Source',
            kind: 'midi',
            withoutDefaultDevice: true,
        });
        trackStore.set({
            tracks: [
                {
                    ...track,
                    devices: [
                        { id: 'yeast-a', name: 'Yeast A', type: 'yeast', bypassed: false, parameterValues: {} },
                        { id: 'yeast-b', name: 'Yeast B', type: 'yeast', bypassed: false, parameterValues: {} },
                    ],
                },
            ],
            selectedTrackId: 'source',
            ghostClips: [],
        });
        registerDeviceStateCopiers();
        setArrangementEventBus({ emit: async () => {} });
        yeastStore.hydrate();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        setActiveYeastDevice('yeast-a');
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: 'arp', type: 'arpeggiator', name: 'Arp' },
        });
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'arp', paramId: 'rate_denom', value: 14 },
        });
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: 'velocity', type: 'velocity', name: 'Velocity', deviceId: 'yeast-a' },
        });
        setActiveYeastDevice('yeast-b');
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: 'transpose', type: 'transposer', name: 'Transpose' },
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        setActiveYeastDevice(null);
        productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
        clearHandlerRegistry();
        stopProjectionBridge();
        trackTemplateCache.templates = null;
        storage.clear();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('loads both saved racks under fresh identities after the template cache reloads', async () => {
        const sourceRacks = ['yeast-a', 'yeast-b'].map((id) => structuredClone(readYeastRack(id).processors));
        expect(sourceRacks.map((rack) => rack.length)).toEqual([2, 1]);
        await executeAppAction({
            type: 'saveTrackTemplate',
            payload: { trackId: 'source', name: 'Saved', category: 'User' },
        });
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'arp', paramId: 'rate_denom', value: 4, deviceId: 'yeast-a' },
        });
        expect(readYeastRack('yeast-a').processors[0]?.params?.rate_denom).toBe(4);
        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'source' } });
        const persisted =
            createLocalStorage<NonNullable<ReturnType<typeof storage.get>>>('sourdaw:track-templates').get();
        expect(persisted).not.toBeNull();
        storage.set(persisted);
        trackTemplateCache.templates = null;
        const template = getTrackTemplates().find((candidate) => candidate.name === 'Saved');
        expect(template).toBeDefined();
        if (!template) {
            throw new Error('Saved template was not persisted');
        }

        await executeAppAction({ type: 'loadTrackTemplate', payload: { templateId: template.id } });
        flushAutomergeStorageWrites();
        const loaded = trackStore.value?.tracks.find((track) => track.id !== 'source');
        expect(loaded).toBeDefined();
        if (!loaded) {
            throw new Error('Template did not create a track');
        }

        const ids = loaded.devices.map((device) => device.id);
        expect(ids).toHaveLength(2);
        expect(ids).not.toContain('yeast-a');
        expect(ids).not.toContain('yeast-b');
        const racks = ids.map((id) => readYeastRack(id).processors);
        expect(racks.map((rack) => rack.map(({ id: _id, ...processor }) => processor))).toEqual(
            sourceRacks.map((rack) => rack.map(({ id: _id, ...processor }) => processor))
        );
        expect(racks[0]?.[0]?.id).not.toBe('arp');
        expect(racks[1]?.[0]?.id).not.toBe('transpose');

        await executeAppAction({ type: 'loadTrackTemplate', payload: { templateId: template.id } });
        flushAutomergeStorageWrites();
        const second = trackStore.value?.tracks.find((track) => track.id !== loaded.id);
        expect(second).toBeDefined();
        if (!second) {
            throw new Error('Second load did not create a track');
        }

        const secondIds = second.devices.map((device) => device.id);
        expect(new Set([...ids, ...secondIds]).size).toBe(4);
        const secondRacks = secondIds.map((id) => structuredClone(readYeastRack(id).processors));
        expect(secondRacks.map((rack) => rack.map(({ id: _id, ...processor }) => processor))).toEqual(
            sourceRacks.map((rack) => rack.map(({ id: _id, ...processor }) => processor))
        );
        expect(new Set([...racks.flat(), ...secondRacks.flat()].map((processor) => processor.id)).size).toBe(6);
        await undo();
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([loaded.id]);
        await redo();
        expect(
            trackStore.value?.tracks.find((track) => track.id === second.id)?.devices.map((device) => device.id)
        ).toEqual(secondIds);
        expect(secondIds.map((id) => readYeastRack(id).processors)).toEqual(secondRacks);
    });

    it.each(['before execution', 'at commit'] as const)(
        'leaves track and rack truth unchanged when template loading is refused %s',
        async (stage) => {
            await executeAppAction({
                type: 'saveTrackTemplate',
                payload: { trackId: 'source', name: 'Saved', category: 'User' },
            });
            const template = getTrackTemplates().find((candidate) => candidate.name === 'Saved');
            if (!template) {
                throw new Error('Saved template was not persisted');
            }

            flushAutomergeStorageWrites();
            const beforeDoc = structuredClone(getCrdtDoc<{ yeast?: unknown }>('root')?.yeast);
            const beforeTracks = structuredClone(trackStore.value?.tracks);
            const beforeRacks = structuredClone(readAllYeastRacks());
            const beforeHistory = undoHistoryStore.value?.past.length;
            let reads = 0;
            productionBriefAdmissionPort.setGuard(() => {
                return { allowsCurrent: () => stage === 'at commit' && reads++ === 0 };
            });

            const failure = await executeAppAction({
                type: 'loadTrackTemplate',
                payload: { templateId: template.id },
            }).then(
                () => {
                    throw new Error('Expected template load to be refused');
                },
                (error: unknown) => error
            );
            expect(isAppActionConflictError(failure)).toBe(true);
            if (stage === 'at commit') {
                expect(reads).toBeGreaterThanOrEqual(2);
            }
            flushAutomergeStorageWrites();
            expect(trackStore.value?.tracks).toEqual(beforeTracks);
            expect(getCrdtDoc<{ yeast?: unknown }>('root')?.yeast).toEqual(beforeDoc);
            expect(readAllYeastRacks()).toEqual(beforeRacks);
            expect(undoHistoryStore.value?.past.length).toBe(beforeHistory);
        }
    );

    it('rolls back both materialized racks when prospective document validation refuses the load', async () => {
        await executeAppAction({
            type: 'saveTrackTemplate',
            payload: { trackId: 'source', name: 'Saved', category: 'User' },
        });
        const template = getTrackTemplates().find((candidate) => candidate.name === 'Saved');
        if (!template) {
            throw new Error('Saved template was not persisted');
        }

        flushAutomergeStorageWrites();
        const beforeDoc = structuredClone(getCrdtDoc<{ yeast?: unknown }>('root')?.yeast);
        const beforeTracks = structuredClone(trackStore.value?.tracks);
        const beforeRacks = structuredClone(readAllYeastRacks());
        const beforeHistory = undoHistoryStore.value?.past.length;
        const original = getArrangementHandlers().loadTrackTemplate;
        const validate = vi.fn((document: Readonly<Record<string, unknown>>, ids: string[]) => {
            expect(ids).toHaveLength(2);
            for (const [index, id] of ids.entries()) {
                expect(holdsKeyedYeastRack(document, id)).toBe(true);
                const rack = readStoredYeastRack(document, id);
                expect(rack).toEqual(expect.objectContaining({ processors: expect.any(Object) }));
                if (
                    typeof rack !== 'object' ||
                    rack === null ||
                    !('processors' in rack) ||
                    typeof rack.processors !== 'object' ||
                    rack.processors === null
                ) {
                    throw new Error('Prospective rack has no processors');
                }
                const expected =
                    index === 0
                        ? [
                              expect.objectContaining({
                                  order: 0,
                                  value: expect.objectContaining({
                                      type: 'arpeggiator',
                                      params: expect.objectContaining({ rate_denom: 14 }),
                                  }),
                              }),
                              expect.objectContaining({
                                  order: 1,
                                  value: expect.objectContaining({ type: 'velocity' }),
                              }),
                          ]
                        : [
                              expect.objectContaining({
                                  order: 0,
                                  value: expect.objectContaining({ type: 'transposer' }),
                              }),
                          ];
                expect(Object.values(rack.processors)).toEqual(expect.arrayContaining(expected));
                expect(Object.keys(rack.processors)).toHaveLength(expected.length);
            }
            return 'test refusal';
        });

        clearHandlerRegistry();
        const maps = getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true });
        registerProductionCommandHandlers(
            maps.map((map) => {
                if (!('loadTrackTemplate' in map)) {
                    return map;
                }
                return {
                    ...map,
                    loadTrackTemplate: {
                        ...original,
                        previewExecution: undefined,
                        execute: async (
                            action: Extract<AppAction, { type: 'loadTrackTemplate' }>,
                            context?: HandlerValidationContext
                        ) => {
                            const result = await original.execute(action, context);
                            if (!result || result.status !== 'written') {
                                throw new Error('Template did not write');
                            }
                            const created = trackStore.value?.tracks.find((track) => track.id !== 'source');
                            if (!created) {
                                throw new Error('Template did not create a track');
                            }
                            const ids = created.devices.map((device) => device.id);
                            return {
                                ...result,
                                commitValidation: {
                                    documentId: 'root',
                                    beforeCommit: () => null,
                                    validateDocument: (document: Readonly<Record<string, unknown>>) =>
                                        validate(document, ids),
                                    release: () => {},
                                },
                            };
                        },
                    },
                };
            })
        );

        const failure = await executeAppAction({
            type: 'loadTrackTemplate',
            payload: { templateId: template.id },
        }).then(
            () => {
                throw new Error('Expected prospective validation refusal');
            },
            (error: unknown) => error
        );
        expect.soft(validate).toHaveBeenCalledOnce();
        expect.soft(validate.mock.results[0]).toEqual({ type: 'return', value: 'test refusal' });
        flushAutomergeStorageWrites();
        expect.soft(trackStore.value?.tracks).toEqual(beforeTracks);
        expect.soft(getCrdtDoc<{ yeast?: unknown }>('root')?.yeast).toEqual(beforeDoc);
        expect.soft(readAllYeastRacks()).toEqual(beforeRacks);
        expect.soft(undoHistoryStore.value?.past.length).toBe(beforeHistory);

        const diagnostic =
            failure instanceof Error
                ? `${failure.name}: ${failure.message}; cause: ${String(failure.cause)}`
                : String(failure);
        expect.soft(diagnostic).not.toContain('runtime compensation failed');
        expect.soft(diagnostic).not.toContain('abort rollback failed');
        if (failure instanceof Error && failure.cause !== undefined) {
            expect.soft(String(failure.cause)).toContain('test refusal');
        }
        expect.soft(isAppActionConflictError(failure), diagnostic).toBe(true);
    });

    it('loads an older template without a rack snapshot', async () => {
        storage.set([
            {
                id: 'legacy',
                name: 'Legacy',
                category: 'User',
                trackKind: 'midi',
                devices: [{ id: 'old-yeast', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
                sends: [],
                gain: 1,
                pan: 0,
                color: '#123456',
                createdAt: 0,
            },
        ]);
        trackTemplateCache.templates = null;
        const template = getTrackTemplates().find((candidate) => candidate.id === 'legacy');
        expect(template).toBeDefined();
        if (!template) {
            throw new Error('Legacy template was not parsed');
        }

        await executeAppAction({ type: 'loadTrackTemplate', payload: { templateId: template.id } });
        const loaded = trackStore.value?.tracks.find((track) => track.id !== 'source');
        expect(loaded?.devices).toHaveLength(1);
        const id = loaded?.devices[0]?.id;
        if (!id) {
            throw new Error('Legacy template did not create its device');
        }
        expect(id).not.toBe('old-yeast');
        expect(readYeastRack(id).processors).toEqual([]);
    });
});
