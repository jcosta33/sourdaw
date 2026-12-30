import { toJS } from '@automerge/automerge';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockAudioContext, MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import {
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { type Track } from '#/modules/Arrangement/stores';

const notifications = vi.hoisted(() => ({
    notifyUser: vi.fn<(message: string, level?: string) => Promise<void>>(),
}));

vi.mock('#/utils/Notification/notifyUser', () => notifications);

async function boot() {
    const [project, crdt, command, arrangement, arrangementStores, audio, { ExportDialog }, storage] =
        await Promise.all([
            import('#/modules/Project/useCases'),
            import('#/modules/CrdtDocument/useCases'),
            import('#/modules/Command/useCases'),
            import('#/modules/Arrangement/useCases'),
            import('#/modules/Arrangement/stores'),
            import('#/modules/AudioEngine/useCases'),
            import('#/modules/AudioRendering/presentations/views'),
            import('#/infra/store/storage/createAutomergeStorage'),
        ]);
    const [
        { fillAudioEngineToken },
        { fillCommandRegisteredPorts },
        { fillCrdtDocumentRegisteredPorts },
        { configureProjectOriginalMediaPort },
        { registerDeviceEnginePorts },
        { getProductionCommandHandlerMaps },
        { registerKernelPorts },
        { registerProjectSlotProjections },
        { registerProjectLifecycle },
        { registerLiveMidiInputPorts },
        { registerSupportingServicePorts },
        { configureOfflineRenderProjections },
        { configureDeviceRuntimeSink },
    ] = await Promise.all([
        import('./fillAudioEngineToken'),
        import('./fillCommandRegisteredPorts'),
        import('./fillCrdtDocumentRegisteredPorts'),
        import('../configureProjectOriginalMediaPort'),
        import('../registerDeviceEnginePorts'),
        import('../getProductionCommandHandlerMaps'),
        import('../registerKernelPorts'),
        import('../registerProjectSlotProjections'),
        import('../registerProjectLifecycle'),
        import('../registerLiveMidiInputPorts'),
        import('../registerSupportingServicePorts'),
        import('../configureOfflineRenderProjections'),
        import('../configureDeviceRuntimeSink'),
    ]);

    fillAudioEngineToken();
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    crdt.initBranchState();
    crdt.registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    registerProjectLifecycle();
    registerKernelPorts();
    configureProjectOriginalMediaPort();
    registerDeviceEnginePorts();
    registerSupportingServicePorts();
    registerLiveMidiInputPorts();
    configureOfflineRenderProjections();
    configureDeviceRuntimeSink();
    arrangement.setArrangementEventBus({ emit: () => Promise.resolve() });
    command.registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    command.setActionHistoryMetadataPort({
        record: crdt.recordActionHistoryEntry,
        recordBatch: crdt.recordActionHistoryEntries,
        markReverted: crdt.markActionHistoryEntryReverted,
        clear: crdt.clearActionHistory,
    });
    crdt.sessionUndoWitnessStampPort.setProvider(command.stampSessionUndoWitness);
    audio.configureDurableAudioBufferOwnership(project.collectDurableOwnedAudioBufferIds);
    project.setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });

    return { project, crdt, command, arrangementStores, audio, ExportDialog, storage };
}

type Runtime = Awaited<ReturnType<typeof boot>>;
type Root = { tracks: { tracks: Track[] } };
type RenderBoundary = 'rendered PCM' | 'PCM durability';

let runtime: Runtime;
let releasePending: (() => void) | undefined;
const blobArrayBuffer = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer');

function installSyntheticAudio(): void {
    const ExistingAudioWorkletNode = globalThis.AudioWorkletNode;
    vi.stubGlobal(
        'AudioWorkletNode',
        class extends ExistingAudioWorkletNode {
            constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
                super(context, name, options);
                this.port.close = () => undefined;
            }
        }
    );
    vi.stubGlobal('AudioBuffer', MockAudioBuffer);
    vi.stubGlobal(
        'AudioContext',
        class {
            constructor() {
                return createMockAudioContext();
            }
        }
    );
    vi.stubGlobal(
        'OfflineAudioContext',
        class {
            constructor(channels: number, length: number, sampleRate: number) {
                const context = createMockAudioContext();
                context.sampleRate = sampleRate;
                return {
                    ...context,
                    length,
                    suspend: undefined,
                    startRendering: () => {
                        const buffer = MockAudioBuffer.create(channels, length, sampleRate);
                        buffer.getChannelData(0).fill(0.375);
                        buffer.getChannelData(1).fill(-0.125);
                        return Promise.resolve(buffer);
                    },
                };
            }
        }
    );
}

function readRawTracks(): Track[] {
    const root = runtime.crdt.getCrdtDoc<Root>(runtime.crdt.DOC_PREFIX_ROOT);
    if (!root) {
        throw new Error('Expected an installed project root');
    }
    return toJS(root).tracks.tracks;
}

function captureProjectWitness() {
    runtime.storage.flushAutomergeStorageWrites();
    return {
        rootIdentity: runtime.crdt.captureProjectRootIdentity(),
        rawTracks: readRawTracks(),
        projectedTracks: structuredClone(runtime.arrangementStores.trackStore.value),
        history: runtime.command.captureUndoHistory(),
    };
}

async function createProject(name: string, kind: 'audio' | 'midi'): Promise<void> {
    expect(await runtime.project.newProject(name)).toBe(true);
    await runtime.command.executeAppAction({
        type: 'addTrack',
        payload: { id: `${name}-track`, name: `${name} material`, kind, withoutDefaultDevice: true },
    });
    runtime.storage.flushAutomergeStorageWrites();
}

async function beginInlineRender(boundary?: RenderBoundary) {
    const reached = Promise.withResolvers<AudioBuffer>();
    const resume = Promise.withResolvers<void>();
    releasePending = resume.resolve;
    const realRender = runtime.audio.renderOffline;
    let rendered: AudioBuffer | undefined;
    vi.spyOn(runtime.audio, 'renderOffline').mockImplementation(async (options) => {
        let buffer: AudioBuffer;
        try {
            buffer = await realRender(options);
        } catch (error) {
            if (boundary) {
                reached.reject(error);
            }
            throw error;
        }
        rendered = buffer;
        if (boundary === 'rendered PCM') {
            reached.resolve(buffer);
            await resume.promise;
        }
        return buffer;
    });

    if (boundary === 'PCM durability') {
        const realEnsure = runtime.audio.ensureCachedAudioBuffersDurable;
        let held = false;
        vi.spyOn(runtime.audio, 'ensureCachedAudioBuffersDurable').mockImplementation(async (ids, scope, options) => {
            if (!held && ids.length === 1 && ids[0]?.startsWith('rendered-')) {
                held = true;
                if (!rendered) {
                    throw new Error('PCM durability began before the real render completed');
                }
                reached.resolve(rendered);
                await resume.promise;
            }
            return realEnsure(ids, scope, options);
        });
    }

    const { ExportDialog } = runtime;
    render(<ExportDialog open onClose={() => undefined} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Render to clip (Inline)' }));
    const target = screen.getByRole('combobox', { name: 'Target track' });
    expect(target).toHaveValue('new');
    expect(within(target).getByRole('option', { name: 'New audio track' })).toHaveProperty('selected', true);
    const start = screen.getByRole('button', { name: 'Render to clip' });
    expect(start).toBeEnabled();
    fireEvent.click(start);

    return { reached: reached.promise, resume: resume.resolve };
}

async function waitForRunSettlement(): Promise<void> {
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel export' })).not.toBeInTheDocument(), {
        timeout: 15_000,
    });
}

async function readCommittedBuffer(bufferId: string): Promise<unknown> {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('sourdaw-audio');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('Could not open audio storage'));
    });
    try {
        return await new Promise((resolve, reject) => {
            const request = database.transaction('buffers', 'readonly').objectStore('buffers').get(bufferId);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error ?? new Error('Could not read rendered PCM'));
        });
    } finally {
        database.close();
    }
}

describe('Render to clip project authority', () => {
    beforeEach(async () => {
        vi.resetModules();
        localStorage.clear();
        sessionStorage.clear();
        notifications.notifyUser.mockReset().mockResolvedValue(undefined);
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        installSyntheticAudio();
        installNativePreparationWorker();
        Object.defineProperty(Blob.prototype, 'arrayBuffer', {
            configurable: true,
            value(this: Blob) {
                return new Promise<ArrayBuffer>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => {
                        if (!(reader.result instanceof ArrayBuffer)) {
                            reject(new Error('Expected an ArrayBuffer from the project snapshot'));
                            return;
                        }
                        resolve(reader.result);
                    };
                    reader.onerror = () => reject(reader.error ?? new Error('Could not read project snapshot'));
                    reader.readAsArrayBuffer(this);
                });
            },
        });
        runtime = await boot();
        await createProject('A', 'audio');
    }, 180_000);

    afterEach(async () => {
        releasePending?.();
        releasePending = undefined;
        cleanup();
        await settleNativePreparationWorkers();
        await runtime.audio.clearRuntimeCachedAudioBuffers();
        runtime.command.clearUndoHistory();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        if (blobArrayBuffer) {
            Object.defineProperty(Blob.prototype, 'arrayBuffer', blobArrayBuffer);
        } else {
            Reflect.deleteProperty(Blob.prototype, 'arrayBuffer');
        }
    }, 30_000);

    it.each(['rendered PCM', 'PCM durability'] as const)(
        'keeps the replacement project and its Undo history untouched when A completes after %s',
        async (boundary) => {
            const outgoingRoot = runtime.crdt.captureProjectRootIdentity();
            const run = await beginInlineRender(boundary);
            const pcm = await run.reached;
            expect(pcm.getChannelData(0)[0]).toBe(0.375);
            expect(pcm.getChannelData(1)[0]).toBe(-0.125);
            await act(async () => {
                await createProject('B', 'midi');
                await runtime.command.executeAppAction({
                    type: 'addClip',
                    payload: {
                        id: 'B-kept-clip',
                        trackId: 'B-track',
                        startBeat: 3,
                        endBeat: 7,
                        name: 'B original edit',
                        type: 'midi',
                    },
                });
            });
            const replacement = captureProjectWitness();
            expect(replacement.rootIdentity).not.toBe(outgoingRoot);
            expect(replacement.rawTracks.find((track) => track.id === 'B-track')?.clips).toMatchObject([
                { id: 'B-kept-clip', startBeat: 3, endBeat: 7 },
            ]);
            notifications.notifyUser.mockClear();

            await act(async () => run.resume());
            await waitForRunSettlement();

            expect(captureProjectWitness()).toEqual(replacement);
            expect(notifications.notifyUser).not.toHaveBeenCalledWith('Rendered audio placed as a new clip', 'success');
            expect(screen.queryByText('Clip ready in the timeline.')).not.toBeInTheDocument();
        },
        60_000
    );

    it('places durable PCM once in the original project and preserves clip identity through Undo and Redo', async () => {
        const original = captureProjectWitness();
        await beginInlineRender();
        await screen.findByText('Clip ready in the timeline.', {}, { timeout: 15_000 });
        await waitForRunSettlement();
        runtime.storage.flushAutomergeStorageWrites();
        const placed = readRawTracks().filter((track) => !original.rawTracks.some((old) => old.id === track.id));
        expect(placed).toHaveLength(1);
        const renderedTrack = placed[0];
        const clip = renderedTrack?.clips[0];
        if (!renderedTrack || !clip?.audioBufferId) {
            throw new Error('Expected the rendered track and its durable clip');
        }
        expect(renderedTrack.clips).toHaveLength(1);
        expect(clip.startBeat).toBe(0);
        expect(await readCommittedBuffer(clip.audioBufferId)).toBeDefined();
        expect(runtime.command.captureUndoHistory().past).toHaveLength(original.history.past.length + 1);

        await runtime.command.executeAppAction({ type: 'undo' });
        runtime.storage.flushAutomergeStorageWrites();
        expect(readRawTracks()).toEqual(original.rawTracks);
        expect(runtime.arrangementStores.trackStore.value?.tracks).toEqual(original.projectedTracks?.tracks);

        await runtime.command.executeAppAction({ type: 'redo' });
        runtime.storage.flushAutomergeStorageWrites();
        expect(readRawTracks().find((track) => track.id === renderedTrack.id)?.clips).toEqual([clip]);
        expect(
            runtime.arrangementStores.trackStore.value?.tracks.find((track) => track.id === renderedTrack.id)?.clips
        ).toEqual([clip]);
        expect(runtime.crdt.captureProjectRootIdentity()).toBe(original.rootIdentity);
    }, 60_000);
});
