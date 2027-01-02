import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    configureAudioDeviceRuntimeSink,
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
    initEngineDeviceCollaborators,
    readAudioEngine,
    updateDeviceParam,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandDeviceVersionsPort,
    executeAppAction,
    executeAppActionBatch,
    executeVersionedCommandEnvelope,
    getMacroHandlers,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    redo,
    serializeVersionedCommandEnvelope,
    undo,
} from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { trackStore } from '../../../stores/trackStore';
import { compileTrackStripInitializationSnapshot } from '../../compileTrackStripInitializationSnapshot';
import { getArrangementHandlers } from '../../getArrangementHandlers';
import { getDeviceContractVersionForCommand } from '../../getDeviceContractVersionForCommand';
import { importMidiFile } from '../../importMidiFile';
import { projectTrackToLiveStrip } from '../../projectTrackToLiveStrip';
import { runtimeGraphTopology } from '../../runtimeGraphTopology';
import { persistBridgedDeviceParameter } from '../setDeviceParameter/persistBridgedDeviceParameter';

// Physical Web Audio nodes are doubled; the engine, graph validation, import,
// Command transaction, CRDT projection, and history are production implementations.
const { createMockAudioContext } = await vi.hoisted(async () => {
    const { createMockAudioContext } = await import('#/helpers/__tests__/audioContext.mock');
    // The production singleton constructs its context when its module loads.
    vi.stubGlobal('AudioContext', createMockAudioContext);
    return { createMockAudioContext };
});
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    readMidiFile: vi.fn(async () => ({
        declaredTrackCount: 1,
        tracks: [
            {
                name: 'Imported',
                notes: [{ id: 'imported-note', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
                ccs: [],
                endTick: 480,
            },
        ],
        truncated: false,
        timing: { format: 0, ticksPerBeat: 480, events: [], complete: true },
    })),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

class MeterWorklet {
    port = { postMessage: vi.fn(), close: vi.fn() };
    connect = vi.fn();
    disconnect = vi.fn();
}

let stopProjection: (() => void) | undefined;

function importedTrack() {
    const track = trackStore.value?.tracks.find((track) => track.name === 'Imported');
    if (!track) {
        throw new Error('Expected completed imported track');
    }
    return track;
}

let audioEngine: ReturnType<typeof readAudioEngine>;

beforeEach(async () => {
    fillAudioEngineToken();
    audioEngine = readAudioEngine();
    fillActionDispatchRegisteredPorts();
    vi.clearAllMocks();
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    vi.stubGlobal('AudioContext', createMockAudioContext);
    vi.stubGlobal('AudioWorkletNode', MeterWorklet);
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('cold imported device edit');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    stopProjection = setupProjectionBridge();
    projectCrdtToStores();
    transportStore.set({ ...defaultTransportState, isPlaying: false, isRecording: false });
    timeSignatureMapStore.set({ changes: [] });
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    flushAutomergeStorageWrites();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    registerHandlerMap(getMacroHandlers());
    macroStore.set({ macros: [], recording: false, currentRecording: [] });
    clearUndoHistory();
    audioEngine.resetGraph();
    configureRuntimeGraphProjectRevisionValidator((revision) => revision === captureProjectRevision());
    configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
    initEngineDeviceCollaborators();
    await audioEngine.initialize();
    expect(trackStore.value?.tracks).toEqual([]);
});

afterEach(() => {
    vi.restoreAllMocks();
    audioEngine.resetGraph();
    configureRuntimeGraphProjectRevisionValidator(null);
    configureRuntimeGraphTopologyValidator(null);
    audioEngine.setUseCaseDeviceCollaborators(null);
    clearUndoHistory();
    clearHandlerRegistry();
    macroStore.set({ macros: [], recording: false, currentRecording: [] });
    stopProjection?.();
    stopProjection = undefined;
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    vi.unstubAllGlobals();
});

describe('device edits on an imported track before first Play', () => {
    it.each([false, true])(
        'retains the Bacteria node and accepts the refreshed snapshot after a band edit (recorded legacy: %s)',
        async (legacy) => {
            await executeAppAction({ type: 'addTrack', payload: { kind: 'audio', name: 'Bacteria topology' } });
            const track = trackStore.value?.tracks.find((item) => item.name === 'Bacteria topology');
            if (!track) {
                throw new Error('Expected audio track');
            }
            const deviceId = 'topology-bacteria';
            await executeAppAction(
                { type: 'addDevice', payload: { trackId: track.id, deviceType: 'bacteria', deviceId } },
                legacy ? { replaysRecordedAction: true } : undefined
            );
            const first = projectTrackToLiveStrip({ trackId: track.id });
            expect(first).toMatchObject({ acceptance: 'accepted', application: 'applied' });
            const node = audioEngine
                .getTrackStrip(track.id)
                ?.deviceNodes.find((device) => device.deviceId === deviceId);
            expect(node).toBeDefined();
            if (!node?.parameterIds) {
                throw new Error('Expected Bacteria node with parameter IDs');
            }
            const beforeIds = Array.from(node.parameterIds);
            expect(beforeIds.includes('linearCrossoverRevision')).toBe(!legacy);
            expect(beforeIds).not.toContain('band0_solo');

            updateDeviceParam(track.id, deviceId, 'band0_solo', 1);
            persistBridgedDeviceParameter(deviceId, 'band0_solo', 1);
            const current = trackStore.value?.tracks.find((item) => item.id === track.id);
            expect(current?.devices.find((device) => device.id === deviceId)?.parameterValues.band0_solo).toBe(1);
            if (!current) {
                throw new Error('Updated audio track missing');
            }
            const snapshot = compileTrackStripInitializationSnapshot(current, trackStore.value?.tracks ?? []);
            expect(snapshot).not.toBeNull();
            if (!snapshot) {
                throw new Error('Updated snapshot missing');
            }
            const expectedIds = snapshot.nodes[0]?.devices.find((device) => device.id === deviceId)?.parameterIds ?? [];
            const liveIds =
                audioEngine.getTrackStrip(track.id)?.deviceNodes.find((device) => device.deviceId === deviceId)
                    ?.parameterIds ?? [];
            expect(expectedIds).toEqual(beforeIds);
            expect(liveIds).toEqual(beforeIds);
            expect(expectedIds.includes('linearCrossoverRevision')).toBe(!legacy);
            const mismatched = {
                ...snapshot,
                nodes: snapshot.nodes.map((source) => ({
                    ...source,
                    devices: source.devices.map((device) =>
                        device.id === deviceId ? { ...device, id: 'different-device' } : device
                    ),
                })),
            };
            expect(audioEngine.initializeTrackStripFromSnapshot(mismatched).acceptance).not.toBe('accepted');
            const second = audioEngine.initializeTrackStripFromSnapshot(snapshot);
            expect(second, JSON.stringify({ beforeIds, expectedIds, liveIds })).toMatchObject({
                acceptance: 'accepted',
                application: 'applied',
            });
            expect(
                audioEngine.getTrackStrip(track.id)?.deviceNodes.find((device) => device.deviceId === deviceId)
            ).toBe(node);
        }
    );

    it('authenticates exact old and current Bacteria Add envelopes and refuses a stale descriptor', async () => {
        await importMidiFile(new File([], 'small.mid'), { shouldContinue: () => true });
        const trackId = importedTrack().id;
        commandDeviceVersionsPort.setDeviceTypeResolver(() => ({}));
        commandDeviceVersionsPort.setResolver(getDeviceContractVersionForCommand);
        const oldAction = {
            type: 'addDevice',
            payload: { trackId, deviceType: 'bacteria', deviceId: 'envelope-old' },
        } as const;
        const newAction = {
            type: 'addDevice',
            payload: {
                trackId,
                deviceType: 'bacteria',
                deviceId: 'envelope-new',
            },
        } as const;
        const stale = migrateLegacyAppActionToVersionedCommandEnvelope({
            action: oldAction,
            expectedEffect: 'Add Bacteria',
            materializationContext: { actions: [oldAction], actionIndex: 0, replaysRecordedAction: true },
        });
        expect(stale.availableDeviceVersions.bacteria).toBe(getDeviceContractVersionForCommand('bacteria'));
        expect(stale.availableDeviceVersions.bacteria).toMatch(/^descriptor-v1:/);
        const staleVersions = { ...stale.availableDeviceVersions, bacteria: 'descriptor-v1:68a92455' };
        await expect(
            executeVersionedCommandEnvelope(
                serializeVersionedCommandEnvelope({
                    ...stale,
                    availableDeviceVersions: staleVersions,
                })
            )
        ).rejects.toMatchObject({ name: 'AppActionConflictError' });
        expect(
            trackStore.value?.tracks
                .find((track) => track.id === trackId)
                ?.devices.some((device) => device.id === 'envelope-old')
        ).toBe(false);

        for (const { action, replaysRecordedAction, expectedRevision } of [
            { action: oldAction, replaysRecordedAction: true, expectedRevision: undefined },
            { action: newAction, replaysRecordedAction: false, expectedRevision: 2 },
        ]) {
            const envelope = migrateLegacyAppActionToVersionedCommandEnvelope({
                action,
                expectedEffect: 'Add Bacteria',
                materializationContext: { actions: [action], actionIndex: 0, replaysRecordedAction },
            });
            expect(envelope.availableDeviceVersions.bacteria).toBe(getDeviceContractVersionForCommand('bacteria'));
            expect(Object.hasOwn(envelope.arguments, 'initialBacteriaLinearCrossoverRevision')).toBe(
                expectedRevision !== undefined
            );
            expect(envelope.arguments.initialBacteriaLinearCrossoverRevision).toBe(expectedRevision);
            const before = structuredClone(envelope.arguments);
            await executeVersionedCommandEnvelope(serializeVersionedCommandEnvelope(envelope));
            expect(envelope.arguments).toEqual(before);
        }
        const devices = trackStore.value?.tracks.find((track) => track.id === trackId)?.devices ?? [];
        expect(devices.find((device) => device.id === 'envelope-old')).toBeDefined();
        expect(devices.find((device) => device.id === 'envelope-old')?.parameterValues).not.toHaveProperty(
            'linearCrossoverRevision'
        );
        expect(devices.find((device) => device.id === 'envelope-new')?.parameterValues.linearCrossoverRevision).toBe(2);
    });

    it('plays old and current recorded Bacteria additions without changing their revisions', async () => {
        await importMidiFile(new File([], 'small.mid'), { shouldContinue: () => true });
        const trackId = importedTrack().id;
        macroStore.set({
            macros: [
                {
                    id: 'old-bacteria',
                    name: 'Old Bacteria',
                    createdAt: 0,
                    actions: [
                        {
                            type: 'addDevice',
                            payload: { trackId, deviceType: 'bacteria', deviceId: 'old-bacteria-device' },
                        },
                    ],
                },
                {
                    id: 'new-bacteria',
                    name: 'New Bacteria',
                    createdAt: 0,
                    actions: [
                        {
                            type: 'addDevice',
                            payload: {
                                trackId,
                                deviceType: 'bacteria',
                                deviceId: 'new-bacteria-device',
                                initialBacteriaLinearCrossoverRevision: 2,
                            },
                        },
                    ],
                },
            ],
            recording: false,
            currentRecording: [],
        });

        await executeAppAction({ type: 'playMacro', payload: { macroId: 'old-bacteria' } });
        await executeAppAction({ type: 'playMacro', payload: { macroId: 'new-bacteria' } });
        const devices = trackStore.value?.tracks.find((track) => track.id === trackId)?.devices ?? [];
        expect(devices.find((device) => device.id === 'old-bacteria-device')).toBeDefined();
        expect(devices.find((device) => device.id === 'old-bacteria-device')?.parameterValues).not.toHaveProperty(
            'linearCrossoverRevision'
        );
        expect(
            devices.find((device) => device.id === 'new-bacteria-device')?.parameterValues.linearCrossoverRevision
        ).toBe(2);
    });

    it('keeps fresh Bacteria revisions through grouped batch undo and redo', async () => {
        await importMidiFile(new File([], 'small.mid'), { shouldContinue: () => true });
        const track = importedTrack();
        const neighbors = structuredClone(track.devices);
        const ids = ['batch-bacteria-one', 'batch-bacteria-two'];
        const groupId = 'add-bacteria-pair';
        clearUndoHistory();

        const result = await executeAppActionBatch(
            ids.map((deviceId) => ({
                type: 'addDevice' as const,
                payload: { trackId: track.id, deviceType: 'bacteria', deviceId },
            })),
            { groupId }
        );
        expect(result.status).toBe('committed');
        const entries = (undoHistoryStore.value?.past ?? []).filter(
            (entry) => entry.kind === 'action' && entry.groupId === groupId
        );
        expect(entries).toHaveLength(2);
        for (const [index, deviceId] of ids.entries()) {
            expect(entries[index]).toMatchObject({
                action: { type: 'addDevice', payload: { deviceId, initialBacteriaLinearCrossoverRevision: 2 } },
            });
        }
        const assertPresent = () => {
            expect(importedTrack().devices).toEqual(
                expect.arrayContaining([
                    ...neighbors,
                    ...ids.map((id) =>
                        expect.objectContaining({
                            id,
                            parameterValues: expect.objectContaining({ linearCrossoverRevision: 2 }),
                        })
                    ),
                ])
            );
            expect(getCrdtDoc('root')?.tracks).toMatchObject({
                tracks: [
                    expect.objectContaining({
                        id: track.id,
                        devices: expect.arrayContaining(
                            ids.map((id) =>
                                expect.objectContaining({
                                    id,
                                    parameterValues: expect.objectContaining({ linearCrossoverRevision: 2 }),
                                })
                            )
                        ),
                    }),
                ],
            });
        };
        assertPresent();
        await undo();
        expect(importedTrack().devices).toEqual(neighbors);
        expect(getCrdtDoc('root')?.tracks).toMatchObject({
            tracks: [
                expect.objectContaining({
                    id: track.id,
                    devices: expect.not.arrayContaining(ids.map((id) => expect.objectContaining({ id }))),
                }),
            ],
        });
        await redo();
        assertPresent();
        projectCrdtToStores();
        assertPresent();
    });

    it('keeps a fresh Bacteria revision through recorded undo and redo', async () => {
        await importMidiFile(new File([], 'small.mid'), { shouldContinue: () => true });
        const track = importedTrack();
        clearUndoHistory();
        await executeAppAction({
            type: 'addDevice',
            payload: { trackId: track.id, deviceType: 'bacteria', deviceId: 'new-bacteria' },
        });
        const added = () => importedTrack().devices.find((device) => device.id === 'new-bacteria');
        expect(added()?.parameterValues.linearCrossoverRevision).toBe(2);
        expect(getCrdtDoc('root')?.tracks).toMatchObject({
            tracks: [
                expect.objectContaining({
                    id: track.id,
                    devices: expect.arrayContaining([
                        expect.objectContaining({
                            id: 'new-bacteria',
                            parameterValues: expect.objectContaining({ linearCrossoverRevision: 2 }),
                        }),
                    ]),
                }),
            ],
        });
        const entry = undoHistoryStore.value?.past.at(-1);
        expect(entry).toMatchObject({
            kind: 'action',
            action: {
                type: 'addDevice',
                payload: {
                    deviceId: 'new-bacteria',
                    initialBacteriaLinearCrossoverRevision: 2,
                },
            },
        });
        await undo();
        expect(added()).toBeUndefined();
        await redo();
        expect(added()?.parameterValues.linearCrossoverRevision).toBe(2);
        projectCrdtToStores();
        expect(added()?.parameterValues.linearCrossoverRevision).toBe(2);
    });

    it.each([3, 2.00000001])(
        'preserves an unknown Bacteria revision %s across project projection',
        async (revision) => {
            await importMidiFile(new File([], 'small.mid'), { shouldContinue: () => true });
            const track = importedTrack();
            await executeAppAction({
                type: 'restoreDevice',
                payload: {
                    trackId: track.id,
                    deviceIndex: track.devices.length,
                    deviceSnapshot: {
                        id: 'unknown-bacteria',
                        name: 'Bacteria',
                        type: 'bacteria',
                        bypassed: false,
                        parameterValues: { mix: 0.5, linearCrossoverRevision: revision },
                    },
                },
            });
            const restored = () => importedTrack().devices.find((device) => device.id === 'unknown-bacteria');
            expect(restored()?.parameterValues.linearCrossoverRevision).toBe(revision);
            expect(getCrdtDoc('root')?.tracks).toMatchObject({
                tracks: [
                    expect.objectContaining({
                        id: track.id,
                        devices: expect.arrayContaining([
                            expect.objectContaining({
                                id: 'unknown-bacteria',
                                parameterValues: expect.objectContaining({ linearCrossoverRevision: revision }),
                            }),
                        ]),
                    }),
                ],
            });
            projectCrdtToStores();
            expect(restored()?.parameterValues.linearCrossoverRevision).toBe(revision);
        }
    );

    it('replays a recorded legacy Bacteria addition without filling its missing revision', async () => {
        await importMidiFile(new File([], 'small.mid'), { shouldContinue: () => true });
        const track = importedTrack();
        await executeAppAction(
            {
                type: 'addDevice',
                payload: { trackId: track.id, deviceType: 'bacteria', deviceId: 'old-bacteria' },
            },
            { replaysRecordedAction: true }
        );
        const added = importedTrack().devices.find((device) => device.id === 'old-bacteria');
        expect(added?.parameterValues).not.toHaveProperty('linearCrossoverRevision');
        expect(getCrdtDoc('root')?.tracks).toMatchObject({
            tracks: [
                expect.objectContaining({
                    id: track.id,
                    devices: expect.arrayContaining([
                        expect.objectContaining({
                            id: 'old-bacteria',
                            parameterValues: expect.not.objectContaining({
                                linearCrossoverRevision: expect.anything(),
                            }),
                        }),
                    ]),
                }),
            ],
        });
    });

    it('removes and restores an EQ while retaining the imported per-note Synth', async () => {
        await importMidiFile(new File([], 'small.mid'), { shouldContinue: () => true });
        const track = importedTrack();
        const synth = structuredClone(track.devices[0]);
        expect(synth?.type).toBe('builtin-synth');
        expect(audioEngine.getTrackStrip(track.id)).toBeUndefined();
        const initialize = vi.spyOn(audioEngine, 'initializeTrackStripFromSnapshot');

        await executeAppAction({
            type: 'addDevice',
            payload: { trackId: track.id, deviceType: 'builtin-eq', deviceId: 'retained-synth-eq' },
        });
        expect(initialize).toHaveBeenCalledTimes(1);
        expect(initialize.mock.calls[0]?.[0]).toMatchObject({
            nodes: [
                expect.objectContaining({
                    devices: [expect.objectContaining({ id: 'retained-synth-eq', type: 'builtin-eq' })],
                }),
            ],
        });
        expect(audioEngine.getTrackStrip(track.id)?.deviceNodes.map((device) => device.deviceId)).toEqual([
            'retained-synth-eq',
        ]);
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: 'retained-synth-eq', paramId: 'eq-mid-freq', value: 2400 },
        });
        await executeAppAction({
            type: 'bypassDevice',
            payload: { deviceId: 'retained-synth-eq', bypassed: true },
        });
        const devices = structuredClone(importedTrack().devices);
        clearUndoHistory();

        await executeAppAction({ type: 'removeDevice', payload: { deviceId: 'retained-synth-eq' } });

        expect(importedTrack().devices).toEqual([synth]);
        expect(audioEngine.getTrackStrip(track.id)?.deviceNodes).toEqual([]);
        await undo();
        expect(importedTrack().devices).toEqual(devices);
        const restoredNodes = audioEngine.getTrackStrip(track.id)?.deviceNodes;
        expect(restoredNodes?.map((device) => device.deviceId)).toEqual(['retained-synth-eq']);
        expect(restoredNodes?.[0]).toMatchObject({ bypassed: true });
        expect(restoredNodes?.[0]?.nodes[1]).toHaveProperty('frequency.value', 2400);
        await redo();
        expect(importedTrack().devices).toEqual([synth]);
        expect(audioEngine.getTrackStrip(track.id)?.deviceNodes).toEqual([]);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('removes the default Synth cleanly and preserves its identity through undo and redo', async () => {
        await expect(importMidiFile(new File([], 'small.mid'), { shouldContinue: () => true })).resolves.toBe(
            'completed'
        );
        const track = importedTrack();
        const synth = structuredClone(track.devices[0]);
        expect(synth?.type).toBe('builtin-synth');
        expect(track.clips).toHaveLength(1);
        expect(audioEngine.getTrackStrip(track.id)).toBeUndefined();
        clearUndoHistory();

        await expect(
            executeAppAction({ type: 'removeDevice', payload: { deviceId: synth!.id } })
        ).resolves.toBeUndefined();
        expect(importedTrack().devices).toEqual([]);
        expect(audioEngine.getTrackStrip(track.id)?.deviceNodes).toEqual([]);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(notifyUser).not.toHaveBeenCalled();

        await undo();
        expect(importedTrack().devices).toEqual([synth]);
        // The default Synth is voiced per note into the strip, without a persistent device node.
        expect(audioEngine.getTrackStrip(track.id)?.deviceNodes).toEqual([]);
        await redo();
        expect(importedTrack().devices).toEqual([]);
        expect(audioEngine.getTrackStrip(track.id)?.deviceNodes).toEqual([]);
        expect(notifyUser).not.toHaveBeenCalled();
    });
    it('keeps an initialization rejection as a committed action failure and sends no parameters', async () => {
        await importMidiFile(new File([], 'small.mid'), { shouldContinue: () => true });
        const track = importedTrack();
        expect(audioEngine.getTrackStrip(track.id)).toBeUndefined();
        const initialize = vi.spyOn(audioEngine, 'initializeTrackStripFromSnapshot').mockReturnValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'injected current-revision refusal',
        });
        const parameters = vi.spyOn(audioEngine, 'updateDeviceParam');
        await expect(
            executeAppAction({
                type: 'addDevice',
                payload: { trackId: track.id, deviceType: 'builtin-eq', deviceId: 'added-eq' },
            })
        ).rejects.toMatchObject({ name: 'AppActionCommittedError' });
        expect(importedTrack().devices.map((device) => device.id)).toContain('added-eq');
        expect(audioEngine.getTrackStrip(track.id)).toBeUndefined();
        expect(initialize).toHaveBeenCalled();
        expect(parameters).not.toHaveBeenCalled();
    });

    it('refuses an existing mismatched source without reinitializing or replacing its live chain', async () => {
        await importMidiFile(new File([], 'small.mid'), { shouldContinue: () => true });
        const track = importedTrack();
        const synth = track.devices[0]!;
        const snapshot = compileTrackStripInitializationSnapshot(track, [track]);
        expect(snapshot).not.toBeNull();
        // Construct the divergent live fixture, then restore the production authority check.
        configureRuntimeGraphTopologyValidator(null);
        const initialized = audioEngine.initializeTrackStripFromSnapshot({
            ...snapshot,
            nodes: [
                {
                    id: track.id,
                    kind: 'midi',
                    devices: [{ id: 'foreign-live-device', type: 'builtin-eq', parameterIds: [] }],
                },
            ],
        });
        expect(initialized).toMatchObject({ acceptance: 'accepted', application: 'applied' });
        configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
        const initialize = vi.spyOn(audioEngine, 'initializeTrackStripFromSnapshot');
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        await expect(executeAppAction({ type: 'removeDevice', payload: { deviceId: synth.id } })).rejects.toMatchObject(
            { name: 'AppActionCommittedError' }
        );
        expect(initialize).not.toHaveBeenCalled();
        expect(audioEngine.getTrackStrip(track.id)?.deviceNodes.map((device) => device.deviceId)).toEqual([
            'foreign-live-device',
        ]);
    });
    it('initializes only the authoritative final chain for a cold consecutive batch', async () => {
        await importMidiFile(new File([], 'small.mid'), { shouldContinue: () => true });
        const track = importedTrack();
        expect(audioEngine.getTrackStrip(track.id)).toBeUndefined();
        const initialize = vi.spyOn(audioEngine, 'initializeTrackStripFromSnapshot');
        const result = await executeAppActionBatch([
            { type: 'removeDevice', payload: { deviceId: track.devices[0]!.id } },
            { type: 'addDevice', payload: { trackId: track.id, deviceType: 'builtin-eq', deviceId: 'final-eq' } },
        ]);
        expect(result.status).toBe('committed');
        expect(initialize).toHaveBeenCalledTimes(1);
        expect(initialize.mock.calls[0]?.[0]).toMatchObject({
            nodes: [expect.objectContaining({ devices: [expect.objectContaining({ id: 'final-eq' })] })],
        });
        expect(audioEngine.getTrackStrip(track.id)?.deviceNodes.map((device) => device.deviceId)).toEqual(['final-eq']);
        expect(importedTrack().devices.map((device) => device.id)).toEqual(['final-eq']);
    });

    it('composes grouped device restorations through the same authoritative final chain', async () => {
        await importMidiFile(new File([], 'small.mid'), { shouldContinue: () => true });
        const track = importedTrack();
        await executeAppAction({ type: 'removeDevice', payload: { deviceId: track.devices[0]!.id } });
        const setup = await executeAppActionBatch([
            { type: 'addDevice', payload: { trackId: track.id, deviceType: 'builtin-eq', deviceId: 'eq-one' } },
            { type: 'addDevice', payload: { trackId: track.id, deviceType: 'builtin-eq', deviceId: 'eq-two' } },
        ]);
        expect(setup.status).toBe('committed');
        const devices = structuredClone(importedTrack().devices);
        clearUndoHistory();
        const removed = await executeAppActionBatch(
            devices.map((device) => ({ type: 'removeDevice' as const, payload: { deviceId: device.id } })),
            { groupId: 'remove-eq-pair' }
        );
        expect(removed.status).toBe('committed');
        expect(audioEngine.getTrackStrip(track.id)?.deviceNodes).toEqual([]);
        await undo();
        expect(importedTrack().devices).toEqual(devices);
        expect(audioEngine.getTrackStrip(track.id)?.deviceNodes.map((device) => device.deviceId)).toEqual(
            devices.map((device) => device.id)
        );
        await redo();
        expect(importedTrack().devices).toEqual([]);
        expect(audioEngine.getTrackStrip(track.id)?.deviceNodes).toEqual([]);
    });

    it('restores the committed EQ controls when undo also reverses an earlier edit in the removal group', async () => {
        await importMidiFile(new File([], 'small.mid'), { shouldContinue: () => true });
        const track = importedTrack();
        await executeAppAction({ type: 'removeDevice', payload: { deviceId: track.devices[0]!.id } });
        await executeAppAction({
            type: 'addDevice',
            payload: { trackId: track.id, deviceType: 'builtin-eq', deviceId: 'grouped-eq' },
        });
        // A non-default value makes omitted replay fail independently of stale snapshot replay.
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: 'grouped-eq', paramId: 'eq-mid-freq', value: 700 },
        });
        const original = structuredClone(importedTrack().devices.find((device) => device.id === 'grouped-eq'));
        expect(original?.parameterValues['eq-mid-freq']).toBe(700);
        clearUndoHistory();
        await executeAppAction(
            { type: 'setDeviceParameter', payload: { deviceId: 'grouped-eq', paramId: 'eq-mid-freq', value: 2400 } },
            { groupId: 'edit-and-remove-eq' }
        );
        await executeAppAction(
            { type: 'removeDevice', payload: { deviceId: 'grouped-eq' } },
            { groupId: 'edit-and-remove-eq' }
        );
        expect(importedTrack().devices.some((device) => device.id === 'grouped-eq')).toBe(false);
        const parameters = vi.spyOn(audioEngine, 'updateDeviceParam');

        await undo();

        expect(importedTrack().devices.find((device) => device.id === 'grouped-eq')).toEqual(original);
        expect(audioEngine.getTrackStrip(track.id)?.deviceNodes.map((device) => device.deviceId)).toContain(
            'grouped-eq'
        );
        const frequencyWrites = parameters.mock.calls.filter(
            ([trackId, deviceId, parameterId]) =>
                trackId === track.id && deviceId === 'grouped-eq' && parameterId === 'eq-mid-freq'
        );
        expect(frequencyWrites.length).toBeGreaterThan(0);
        expect(frequencyWrites.at(-1)?.[3]).toBe(700);
        expect(frequencyWrites.every(([, , , value]) => value === 700)).toBe(true);
        const restoredNode = audioEngine
            .getTrackStrip(track.id)
            ?.deviceNodes.find((device) => device.deviceId === 'grouped-eq');
        expect(restoredNode?.nodes[1]).toHaveProperty('frequency.value', 700);

        await redo();
        expect(importedTrack().devices.some((device) => device.id === 'grouped-eq')).toBe(false);
        expect(audioEngine.getTrackStrip(track.id)?.deviceNodes.map((device) => device.deviceId)).not.toContain(
            'grouped-eq'
        );
        expect(notifyUser).not.toHaveBeenCalled();
    });
});
