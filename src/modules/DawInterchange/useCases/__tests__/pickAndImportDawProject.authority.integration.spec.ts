import { strToU8, zipSync } from 'fflate';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import {
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { extractSha256Hex, hashBytesSha256 } from '#/infra/archive/contentHash';
import { createCrc32 } from '#/infra/archive/crc32';
import { createStreamingStoreZipWriter } from '#/infra/archive/createStreamingStoreZipWriter';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { installTransactionalIndexedDb } from '#/infra/testing/installTransactionalIndexedDb';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

const mocks = vi.hoisted(() => ({
    pickFiles: vi.fn(),
    settleOutgoingProject: vi.fn(),
    beforeZipExtract: null as ((phase: string) => Promise<void>) | null,
}));

vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    pickFiles: mocks.pickFiles,
    settleOutgoingProject: mocks.settleOutgoingProject,
}));

// jsdom lacks Worker transport; extraction still runs the production ZIP core.
vi.mock('../../repositories/extractDawProjectZipEntries', async () => {
    const { extractDawProjectZipEntriesInProcess } = await import('../../testing/extractDawProjectZipEntriesInProcess');
    return {
        extractDawProjectZipEntries: vi.fn(
            async (input: Parameters<typeof extractDawProjectZipEntriesInProcess>[0]) => {
                await mocks.beforeZipExtract?.(input.phase);
                return extractDawProjectZipEntriesInProcess(input);
            }
        ),
    };
});

function dawProjectBytes(title: string, trackName: string, withWarning = false): ArrayBuffer {
    const warningLane = withWarning
        ? `<Points name="Cutoff" track="lead"><Target parameter="cutoff"/><RealPoint time="0" value="0.5"/></Points>`
        : '';
    const xml = `<Project version="1.0">
        <Transport><Tempo value="132"/><TimeSignature numerator="4" denominator="4"/></Transport>
        <Structure>
            <Track id="lead" name="${trackName}" contentType="notes"><Channel id="lead-channel"/></Track>
        </Structure>
        <Arrangement timeUnit="beats"><Lanes timeUnit="beats">
            <Clips track="lead"><Clip time="0" duration="4" name="Theme"><Notes><Note time="0" duration="1" key="60" vel="0.8"/></Notes></Clip></Clips>
            ${warningLane}
        </Lanes></Arrangement>
    </Project>`;
    const bytes = zipSync({
        'project.xml': strToU8(xml),
        'metadata.xml': strToU8(`<MetaData><Title>${title}</Title></MetaData>`),
    });
    return Uint8Array.from(bytes).buffer;
}

function createDawProjectFile(
    fileName: string,
    bytes: ArrayBuffer,
    options?: { delayed?: boolean }
): {
    file: File;
    readBuffer: ReturnType<typeof vi.spyOn>;
    deferred: PromiseWithResolvers<ArrayBuffer> | null;
} {
    const file = new File([bytes], fileName);
    if (options?.delayed) {
        const deferred = Promise.withResolvers<ArrayBuffer>();
        const readBuffer = vi.spyOn(file, 'arrayBuffer').mockReturnValueOnce(deferred.promise);
        return { file, readBuffer, deferred };
    }
    const readBuffer = vi.spyOn(file, 'arrayBuffer');
    return { file, readBuffer, deferred: null };
}

function mockNextBrowserPickedFile(file: File): ReturnType<typeof vi.spyOn> {
    return vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementationOnce(function (this: HTMLInputElement) {
        Object.defineProperty(this, 'files', { configurable: true, value: [file] });
        this.dispatchEvent(new Event('change'));
    });
}

async function createSourdawProjectFile(title: string, trackName: string): Promise<File> {
    const projectId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const data = {
        version: 2,
        meta: {
            projectId,
            name: title,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        arrangement: {
            tracks: [
                { id: 'sourdaw-master', name: 'Master', kind: 'master', clips: [] },
                { id: 'sourdaw-track', name: trackName, kind: 'audio', clips: [] },
            ],
        },
    };
    const encoder = new TextEncoder();
    const snapshotBytes = encoder.encode(JSON.stringify(data));
    const snapshotHash = hashBytesSha256(snapshotBytes);
    const snapshotPath = `snapshot.${extractSha256Hex(snapshotHash)}.json`;
    const manifestBytes = encoder.encode(
        JSON.stringify({
            format: 'sourdaw-portable-v1',
            version: 1,
            projectId,
            snapshot: { path: snapshotPath, contentHash: snapshotHash, byteLength: snapshotBytes.byteLength },
            assets: [],
            missingBufferIds: [],
            originalMedia: [],
            unavailableOriginals: [],
        })
    );
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const writer = createStreamingStoreZipWriter({
        sink: (chunk) => {
            chunks.push(chunk);
        },
    });
    const snapshotCrc = createCrc32();
    snapshotCrc.update(snapshotBytes);
    await writer.beginEntry({ path: snapshotPath, byteLength: snapshotBytes.byteLength, crc32: snapshotCrc.digest() });
    await writer.write(snapshotBytes);
    await writer.endEntry();
    const manifestCrc = createCrc32();
    manifestCrc.update(manifestBytes);
    await writer.beginEntry({
        path: 'manifest.json',
        byteLength: manifestBytes.byteLength,
        crc32: manifestCrc.digest(),
    });
    await writer.write(manifestBytes);
    await writer.endEntry();
    await writer.finish();
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const archive = new Uint8Array(new ArrayBuffer(total));
    let offset = 0;
    for (const chunk of chunks) {
        archive.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new File([archive], `${title}.sourdaw`, { type: 'application/octet-stream' });
}

async function importRuntime() {
    const [
        lifecycle,
        projections,
        devices,
        supporting,
        project,
        projectStores,
        crdt,
        command,
        commandStores,
        arrangement,
        arrangementStores,
        midi,
        transport,
        audio,
        picker,
        workspace,
    ] = await Promise.all([
        import('#/app/registerProjectLifecycle'),
        import('#/app/registerProjectSlotProjections'),
        import('#/app/registerDeviceEnginePorts'),
        import('#/app/registerSupportingServicePorts'),
        import('#/modules/Project/useCases'),
        import('#/modules/Project/stores'),
        import('#/modules/CrdtDocument/useCases'),
        import('#/modules/Command/useCases'),
        import('#/modules/Command/stores'),
        import('#/modules/Arrangement/useCases'),
        import('#/modules/Arrangement/stores'),
        import('#/modules/MIDI/stores'),
        import('#/modules/Transport/stores'),
        import('#/modules/AudioEngine/useCases'),
        import('../pickAndImportDawProject'),
        import('#/modules/WorkspaceShell/useCases'),
    ]);
    return {
        picker,
        workspace,
        project,
        projectStores,
        crdt,
        command,
        commandStores,
        arrangement,
        arrangementStores,
        midi,
        transport,
        audio,
        lifecycle,
        projections,
        devices,
        supporting,
    };
}

type RootCrdtDoc = {
    tracks?: { tracks: ReadonlyArray<{ name: string }> };
};

let runtime: Awaited<ReturnType<typeof importRuntime>>;
let database: ReturnType<typeof installTransactionalIndexedDb> | undefined;
let setupComplete = false;
const stopAutosaves: Array<() => void> = [];
let notifications: NotifyPayload[] = [];
let confirms: ConfirmPayload[] = [];
let unsubscribeNotifications = () => {};
let unsubscribeConfirms = () => {};

function captureAuthority() {
    flushAutomergeStorageWrites();
    return {
        root: runtime.crdt.captureProjectRootIdentity(),
        documents: runtime.crdt
            .getCrdtDocIds()
            .toSorted()
            .map((id) => [id, JSON.stringify(runtime.crdt.getCrdtDoc(id))]),
        project: structuredClone(runtime.projectStores.projectStore.value),
        tracks: structuredClone(runtime.arrangementStores.trackStore.value),
        midi: structuredClone(runtime.midi.midiStore.value),
        transport: structuredClone(runtime.transport.transportStore.value),
        history: runtime.commandStores.undoHistoryStore.value,
        notices: [...notifications],
    };
}

async function seedBaselineProject(name = 'Open Baseline', editedMasterName = 'Baseline Master'): Promise<void> {
    await expect(runtime.project.newProject(name, { outgoingProject: 'discard' })).resolves.toBe(true);
    const masterId = runtime.arrangementStores.trackStore.value?.tracks[0]?.id;
    if (!masterId) {
        throw new Error('Expected baseline Master track');
    }
    await runtime.command.executeAppAction({
        type: 'renameTrack',
        payload: { trackId: masterId, name: editedMasterName },
    });
    expect(runtime.commandStores.undoHistoryStore.value?.past).toHaveLength(1);
}

/** The .sourdaw import saves the open project first, so these cases need the real Save. */
function registerRealSave(): void {
    installNativePreparationWorker();
    runtime.commandStores.registerHandlerMap({ saveProject: runtime.workspace.getWorkspaceHandlers().saveProject });
}

async function recordSuccessorEdit(name = 'Successor Edit'): Promise<void> {
    const firstTrackId = runtime.arrangementStores.trackStore.value?.tracks[0]?.id;
    if (!firstTrackId) {
        throw new Error('Expected successor track');
    }
    await runtime.command.executeAppAction({
        type: 'renameTrack',
        payload: { trackId: firstTrackId, name },
    });
    expect(runtime.commandStores.undoHistoryStore.value?.past).toHaveLength(1);
}

describe('pickAndImportDawProject authority and delayed read intent', () => {
    beforeAll(async () => {
        database = installTransactionalIndexedDb();
        runtime = await importRuntime();
        fillAudioEngineToken();
        runtime.lifecycle.registerProjectLifecycle();
        runtime.projections.registerProjectSlotProjections();
        runtime.devices.registerDeviceEnginePorts();
        runtime.supporting.registerSupportingServicePorts();
        setupComplete = true;
    }, 120_000);

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.pickFiles.mockReset();
        mocks.settleOutgoingProject.mockReset();
        mocks.beforeZipExtract = null;
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        localStorage.clear();
        Container.clear();
        fillAudioEngineToken();
        runtime.project.resetProjectStoresForProject();
        runtime.crdt.resetCrdtProjectAuthority('DAWproject picker authority integration');
        runtime.crdt.registerCrdtStorageRuntime();
        runtime.projectStores.projectStore.set({
            ...runtime.projectStores.defaultProjectStoreState,
            loading: false,
            initialized: true,
        });
        runtime.projectStores.projectLoadFailureStore.set(null);
        runtime.commandStores.clearHandlerRegistry();
        runtime.commandStores.registerHandlerMap(runtime.arrangement.getArrangementHandlers());
        runtime.commandStores.registerHandlerMap(runtime.project.getProjectHandlers());
        runtime.command.clearUndoHistory();
        runtime.command.resetActionReplayAuthority();
        runtime.arrangement.setArrangementEventBus({ emit: () => Promise.resolve() });
        runtime.project.setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => Promise.resolve(),
        });
        runtime.audio.configureDurableAudioBufferOwnership(runtime.project.collectDurableOwnedAudioBufferIds);
        const startAutosave = runtime.crdt.startCrdtAutoSave;
        vi.spyOn(runtime.crdt, 'startCrdtAutoSave').mockImplementation(() => {
            const stop = startAutosave();
            stopAutosaves.push(stop);
            return stop;
        });
        mocks.settleOutgoingProject.mockResolvedValue('save-closed-takes');
        notifications = [];
        confirms = [];
        const bus = createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>();
        unsubscribeNotifications = bus.on('ui.notify', (notice) => {
            notifications.push(notice);
        });
        unsubscribeConfirms = bus.on('ui.confirm', (confirm) => {
            confirms.push(confirm);
        });
        setNotificationEventBus(bus);
    });

    afterEach(async () => {
        if (!setupComplete) {
            return;
        }
        await settleNativePreparationWorkers();
        for (const stop of stopAutosaves.splice(0)) {
            stop();
        }
        unsubscribeNotifications();
        unsubscribeConfirms();
        runtime.command.clearUndoHistory();
        runtime.commandStores.clearHandlerRegistry();
        await runtime.audio.clearRuntimeCachedAudioBuffers();
        configureAutomergeStoragePort(null);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    afterAll(async () => {
        await database?.dispose();
    });

    it('lets newProject win during pre-save and refuses stale file read and notices', async () => {
        const { file, readBuffer } = createDawProjectFile(
            'stale.dawproject',
            dawProjectBytes('Stale DAWproject', 'Stale Lead', true)
        );
        mocks.pickFiles.mockResolvedValueOnce([file]);
        const save = Promise.withResolvers<'save-closed-takes'>();
        mocks.settleOutgoingProject.mockReturnValueOnce(save.promise);

        const pendingImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(mocks.settleOutgoingProject).toHaveBeenCalledOnce());

        await expect(runtime.project.newProject('New Session', { outgoingProject: 'discard' })).resolves.toBe(true);
        await recordSuccessorEdit('New Master');
        const before = captureAuthority();

        save.resolve('save-closed-takes');
        await expect(pendingImport).resolves.toBe(false);

        expect(readBuffer).not.toHaveBeenCalled();
        expect(captureAuthority()).toEqual(before);
        expect(runtime.projectStores.projectStore.value?.name).toBe('New Session');
        expect(runtime.arrangementStores.trackStore.value?.tracks.map((track) => track.name)).toEqual(['New Master']);
        expect(notifications).toEqual(before.notices);
    });

    it('lets newProject win during delayed File.arrayBuffer() read and refuses stale apply and notices', async () => {
        const { file, readBuffer, deferred } = createDawProjectFile(
            'stale.dawproject',
            dawProjectBytes('Stale DAWproject', 'Stale Lead', true),
            { delayed: true }
        );
        mocks.pickFiles.mockResolvedValueOnce([file]);

        const pendingImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(readBuffer).toHaveBeenCalledOnce());

        await expect(runtime.project.newProject('New Session', { outgoingProject: 'discard' })).resolves.toBe(true);
        await recordSuccessorEdit('New Master');
        const before = captureAuthority();

        deferred!.resolve(dawProjectBytes('Stale DAWproject', 'Stale Lead', true));
        await expect(pendingImport).resolves.toBe(false);

        expect(captureAuthority()).toEqual(before);
        expect(runtime.projectStores.projectStore.value?.name).toBe('New Session');
        expect(runtime.arrangementStores.trackStore.value?.tracks.map((track) => track.name)).toEqual(['New Master']);
    });

    it('lets pickAndImportProjectFile (.sourdaw) win during pre-save and refuses stale DAWproject read', async () => {
        registerRealSave();
        const { file: dawFile, readBuffer } = createDawProjectFile(
            'stale.dawproject',
            dawProjectBytes('Stale DAWproject', 'Stale Lead', true)
        );
        const sourdawFile = await createSourdawProjectFile('Opened Sourdaw', 'Sourdaw Track');
        mocks.pickFiles.mockResolvedValueOnce([dawFile]);
        mockNextBrowserPickedFile(sourdawFile);
        const save = Promise.withResolvers<'save-closed-takes'>();
        mocks.settleOutgoingProject.mockReturnValueOnce(save.promise);

        const pendingImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(mocks.settleOutgoingProject).toHaveBeenCalledOnce());

        await expect(runtime.project.pickAndImportProjectFile()).resolves.toBe(true);
        await recordSuccessorEdit('Sourdaw Master');
        const before = captureAuthority();

        save.resolve('save-closed-takes');
        await expect(pendingImport).resolves.toBe(false);

        expect(readBuffer).not.toHaveBeenCalled();
        expect(captureAuthority()).toEqual(before);
        expect(runtime.projectStores.projectStore.value?.name).toBe('Opened Sourdaw');
        expect(runtime.arrangementStores.trackStore.value?.tracks.map((track) => track.name)).toEqual([
            'Sourdaw Master',
            'Sourdaw Track',
        ]);
    });

    it('lets pickAndImportProjectFile (.sourdaw) win during delayed File.arrayBuffer() read', async () => {
        registerRealSave();
        const {
            file: dawFile,
            readBuffer,
            deferred,
        } = createDawProjectFile('stale.dawproject', dawProjectBytes('Stale DAWproject', 'Stale Lead', true), {
            delayed: true,
        });
        const sourdawFile = await createSourdawProjectFile('Opened Sourdaw', 'Sourdaw Track');
        mocks.pickFiles.mockResolvedValueOnce([dawFile]);
        mockNextBrowserPickedFile(sourdawFile);

        const pendingImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(readBuffer).toHaveBeenCalledOnce());

        await expect(runtime.project.pickAndImportProjectFile()).resolves.toBe(true);
        await recordSuccessorEdit('Sourdaw Master');
        const before = captureAuthority();

        deferred!.resolve(dawProjectBytes('Stale DAWproject', 'Stale Lead', true));
        await expect(pendingImport).resolves.toBe(false);

        expect(captureAuthority()).toEqual(before);
        expect(runtime.projectStores.projectStore.value?.name).toBe('Opened Sourdaw');
        expect(runtime.arrangementStores.trackStore.value?.tracks.map((track) => track.name)).toEqual([
            'Sourdaw Master',
            'Sourdaw Track',
        ]);
    });

    it('lets createFromTemplate win during pre-save and refuses stale DAWproject read', async () => {
        const { file, readBuffer } = createDawProjectFile(
            'stale.dawproject',
            dawProjectBytes('Stale DAWproject', 'Stale Lead', true)
        );
        mocks.pickFiles.mockResolvedValueOnce([file]);
        const save = Promise.withResolvers<'save-closed-takes'>();
        mocks.settleOutgoingProject.mockReturnValueOnce(save.promise);

        const pendingImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(mocks.settleOutgoingProject).toHaveBeenCalledOnce());

        await expect(runtime.project.createFromTemplate('pop-song', { outgoingProject: 'discard' })).resolves.toBe(
            true
        );
        await recordSuccessorEdit('Template Master');
        const before = captureAuthority();

        save.resolve('save-closed-takes');
        await expect(pendingImport).resolves.toBe(false);

        expect(readBuffer).not.toHaveBeenCalled();
        expect(captureAuthority()).toEqual(before);
        expect(runtime.projectStores.projectStore.value?.name).toBe('Pop Song');
    });

    it('lets createFromTemplate win during delayed File.arrayBuffer() read', async () => {
        const { file, readBuffer, deferred } = createDawProjectFile(
            'stale.dawproject',
            dawProjectBytes('Stale DAWproject', 'Stale Lead', true),
            { delayed: true }
        );
        mocks.pickFiles.mockResolvedValueOnce([file]);

        const pendingImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(readBuffer).toHaveBeenCalledOnce());

        await expect(runtime.project.createFromTemplate('pop-song', { outgoingProject: 'discard' })).resolves.toBe(
            true
        );
        await recordSuccessorEdit('Template Master');
        const before = captureAuthority();

        deferred!.resolve(dawProjectBytes('Stale DAWproject', 'Stale Lead', true));
        await expect(pendingImport).resolves.toBe(false);

        expect(captureAuthority()).toEqual(before);
        expect(runtime.projectStores.projectStore.value?.name).toBe('Pop Song');
    });

    it('lets a second pickAndImportDawProject win during pre-save of the first', async () => {
        const { file: firstFile, readBuffer: firstReadBuffer } = createDawProjectFile(
            'first.dawproject',
            dawProjectBytes('First Stale', 'First Track', true)
        );
        const { file: secondFile } = createDawProjectFile(
            'second.dawproject',
            dawProjectBytes('Second Winner', 'Second Track', false)
        );
        mocks.pickFiles.mockResolvedValueOnce([firstFile]).mockResolvedValueOnce([secondFile]);
        const firstSave = Promise.withResolvers<'save-closed-takes'>();
        mocks.settleOutgoingProject.mockReturnValueOnce(firstSave.promise);

        const firstImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(mocks.settleOutgoingProject).toHaveBeenCalledOnce());

        await expect(runtime.picker.pickAndImportDawProject()).resolves.toBe(true);
        await recordSuccessorEdit('Second Master');
        const before = captureAuthority();

        firstSave.resolve('save-closed-takes');
        await expect(firstImport).resolves.toBe(false);

        expect(firstReadBuffer).not.toHaveBeenCalled();
        expect(captureAuthority()).toEqual(before);
        expect(runtime.projectStores.projectStore.value?.name).toBe('Second Winner');
        expect(runtime.arrangementStores.trackStore.value?.tracks.map((track) => track.name)).toEqual([
            'Second Master',
            'Second Track',
        ]);
        expect(notifications.map((notice) => [notice.level, notice.message])).toEqual([
            ['success', 'Imported Second Winner (2 tracks)'],
        ]);
    });

    it('lets a second pickAndImportDawProject win when its read completes during the first delayed read', async () => {
        const {
            file: firstFile,
            readBuffer: firstReadBuffer,
            deferred: firstDeferred,
        } = createDawProjectFile('first.dawproject', dawProjectBytes('First Stale', 'First Track', true), {
            delayed: true,
        });
        const { file: secondFile } = createDawProjectFile(
            'second.dawproject',
            dawProjectBytes('Second Winner', 'Second Track', false)
        );
        mocks.pickFiles.mockResolvedValueOnce([firstFile]).mockResolvedValueOnce([secondFile]);

        const firstImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(firstReadBuffer).toHaveBeenCalledOnce());

        await expect(runtime.picker.pickAndImportDawProject()).resolves.toBe(true);
        await recordSuccessorEdit('Second Master');
        const before = captureAuthority();

        firstDeferred!.resolve(dawProjectBytes('First Stale', 'First Track', true));
        await expect(firstImport).resolves.toBe(false);

        expect(captureAuthority()).toEqual(before);
        expect(runtime.projectStores.projectStore.value?.name).toBe('Second Winner');
        expect(runtime.arrangementStores.trackStore.value?.tracks.map((track) => track.name)).toEqual([
            'Second Master',
            'Second Track',
        ]);
        expect(notifications.map((notice) => [notice.level, notice.message])).toEqual([
            ['success', 'Imported Second Winner (2 tracks)'],
        ]);
    });

    it('ends on the second DAWproject when the older delayed read finishes before the slower second read', async () => {
        const {
            file: firstFile,
            readBuffer: firstReadBuffer,
            deferred: firstDeferred,
        } = createDawProjectFile('first.dawproject', dawProjectBytes('First Stale', 'First Track', true), {
            delayed: true,
        });
        const {
            file: secondFile,
            readBuffer: secondReadBuffer,
            deferred: secondDeferred,
        } = createDawProjectFile('second.dawproject', dawProjectBytes('Second Winner', 'Second Track', false), {
            delayed: true,
        });
        mocks.pickFiles.mockResolvedValueOnce([firstFile]).mockResolvedValueOnce([secondFile]);

        const firstImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(firstReadBuffer).toHaveBeenCalledOnce());

        const secondImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(secondReadBuffer).toHaveBeenCalledOnce());

        firstDeferred!.resolve(dawProjectBytes('First Stale', 'First Track', true));
        await expect(firstImport).resolves.toBe(false);

        secondDeferred!.resolve(dawProjectBytes('Second Winner', 'Second Track', false));
        await expect(secondImport).resolves.toBe(true);

        flushAutomergeStorageWrites();
        expect(runtime.projectStores.projectStore.value?.name).toBe('Second Winner');
        expect(runtime.arrangementStores.trackStore.value?.tracks.map((track) => track.name)).toEqual([
            'Master',
            'Second Track',
        ]);
        expect(runtime.crdt.getCrdtDoc<RootCrdtDoc>('root')?.tracks?.tracks.map((track) => track.name)).toEqual([
            'Master',
            'Second Track',
        ]);
        expect(runtime.commandStores.undoHistoryStore.value?.past).toHaveLength(0);
        expect(notifications.map((notice) => [notice.level, notice.message])).toEqual([
            ['success', 'Imported Second Winner (2 tracks)'],
        ]);
    });

    it('lets a second pickAndImportDawProject held in pre-save invalidate the first delayed read before prepare', async () => {
        await seedBaselineProject('Open Baseline', 'Baseline Master');
        const before = captureAuthority();
        const {
            file: firstFile,
            readBuffer: firstReadBuffer,
            deferred: firstDeferred,
        } = createDawProjectFile('first.dawproject', dawProjectBytes('First Stale', 'First Track', true), {
            delayed: true,
        });
        const { file: secondFile } = createDawProjectFile(
            'second.dawproject',
            dawProjectBytes('Second Winner', 'Second Track', false)
        );
        mocks.pickFiles.mockResolvedValueOnce([firstFile]).mockResolvedValueOnce([secondFile]);
        const secondSave = Promise.withResolvers<'save-closed-takes'>();
        mocks.settleOutgoingProject
            .mockResolvedValueOnce('save-closed-takes')
            .mockReturnValueOnce(secondSave.promise);

        const firstImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(firstReadBuffer).toHaveBeenCalledOnce());

        const secondImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(mocks.settleOutgoingProject).toHaveBeenCalledTimes(2));

        firstDeferred!.resolve(dawProjectBytes('First Stale', 'First Track', true));
        await expect(firstImport).resolves.toBe(false);
        expect(notifications).toEqual([]);
        expect(captureAuthority()).toEqual(before);

        secondSave.resolve('save-closed-takes');
        await expect(secondImport).resolves.toBe(true);

        flushAutomergeStorageWrites();
        expect(runtime.projectStores.projectStore.value?.name).toBe('Second Winner');
        expect(runtime.arrangementStores.trackStore.value?.tracks.map((track) => track.name)).toEqual([
            'Master',
            'Second Track',
        ]);
        expect(runtime.crdt.getCrdtDoc<RootCrdtDoc>('root')?.tracks?.tracks.map((track) => track.name)).toEqual([
            'Master',
            'Second Track',
        ]);
        expect(runtime.commandStores.undoHistoryStore.value?.past).toHaveLength(0);
        expect(notifications.map((notice) => [notice.level, notice.message])).toEqual([
            ['success', 'Imported Second Winner (2 tracks)'],
        ]);
    });

    it('keeps the open project intact on Open-Recent withdrawal during pre-save', async () => {
        await seedBaselineProject('Open Baseline', 'Baseline Master');
        const before = captureAuthority();
        const { file, readBuffer } = createDawProjectFile(
            'withdrawn.dawproject',
            dawProjectBytes('Withdrawn Project', 'Withdrawn Track', true)
        );
        mocks.pickFiles.mockResolvedValueOnce([file]);
        const save = Promise.withResolvers<'save-closed-takes'>();
        mocks.settleOutgoingProject.mockReturnValueOnce(save.promise);

        const pendingImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(mocks.settleOutgoingProject).toHaveBeenCalledOnce());

        runtime.project.pendingProjectReplacements.withdraw();
        save.resolve('save-closed-takes');

        await expect(pendingImport).resolves.toBe(false);
        expect(readBuffer).not.toHaveBeenCalled();
        expect(captureAuthority()).toEqual(before);
    });

    it('keeps the open project intact on Open-Recent withdrawal during delayed File.arrayBuffer() read', async () => {
        await seedBaselineProject('Open Baseline', 'Baseline Master');
        const before = captureAuthority();
        const { file, readBuffer, deferred } = createDawProjectFile(
            'withdrawn.dawproject',
            dawProjectBytes('Withdrawn Project', 'Withdrawn Track', true),
            { delayed: true }
        );
        mocks.pickFiles.mockResolvedValueOnce([file]);

        const pendingImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(readBuffer).toHaveBeenCalledOnce());

        runtime.project.pendingProjectReplacements.withdraw();
        deferred!.resolve(dawProjectBytes('Withdrawn Project', 'Withdrawn Track', true));

        await expect(pendingImport).resolves.toBe(false);
        expect(captureAuthority()).toEqual(before);
    });

    it('notifies an error and preserves the open project when current import fails to parse', async () => {
        await seedBaselineProject('Open Baseline', 'Baseline Master');
        const before = captureAuthority();
        const { file } = createDawProjectFile('corrupt.dawproject', new Uint8Array([1, 2, 3, 4]).buffer);
        mocks.pickFiles.mockResolvedValueOnce([file]);

        await expect(runtime.picker.pickAndImportDawProject()).resolves.toBe(false);

        expect(notifications).toHaveLength(1);
        expect(notifications[0]?.level).toBe('error');
        expect(notifications[0]?.message).toContain('Failed to read DAWproject file:');
        const after = captureAuthority();
        expect({ ...after, notices: before.notices }).toEqual(before);
    });

    it('refuses an invalid delayed File.arrayBuffer() read before parsing and suppresses error notices when superseded', async () => {
        const { file, readBuffer, deferred } = createDawProjectFile(
            'corrupt.dawproject',
            new Uint8Array([1, 2, 3, 4]).buffer,
            { delayed: true }
        );
        mocks.pickFiles.mockResolvedValueOnce([file]);

        const pendingImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(readBuffer).toHaveBeenCalledOnce());

        await expect(runtime.project.newProject('Successor Session', { outgoingProject: 'discard' })).resolves.toBe(
            true
        );
        await recordSuccessorEdit('Successor Master');
        const before = captureAuthority();

        deferred!.resolve(new Uint8Array([1, 2, 3, 4]).buffer);
        await expect(pendingImport).resolves.toBe(false);

        expect(captureAuthority()).toEqual(before);
    });

    it('suppresses parse failure notifications and preserves successor when parseDawProject fails after File.arrayBuffer() resolves', async () => {
        const { file } = createDawProjectFile('corrupt.dawproject', new Uint8Array([1, 2, 3, 4]).buffer);
        mocks.pickFiles.mockResolvedValueOnce([file]);
        const parseEntered = Promise.withResolvers<void>();
        const parseGate = Promise.withResolvers<void>();
        mocks.beforeZipExtract = async (phase) => {
            if (phase === 'header') {
                mocks.beforeZipExtract = null;
                parseEntered.resolve();
                await parseGate.promise;
            }
        };

        const pendingImport = runtime.picker.pickAndImportDawProject();
        await parseEntered.promise;

        await expect(runtime.project.newProject('Successor Session', { outgoingProject: 'discard' })).resolves.toBe(
            true
        );
        await recordSuccessorEdit('Successor Master');
        const before = captureAuthority();

        parseGate.resolve();
        await expect(pendingImport).resolves.toBe(false);

        expect(captureAuthority()).toEqual(before);
        expect(notifications).toEqual(before.notices);
    });

    it('aborts cleanly when newProject wins while pickAndImportDawProject is paused inside parseDawProject', async () => {
        const { file } = createDawProjectFile('first.dawproject', dawProjectBytes('First Stale', 'First Track', true));
        mocks.pickFiles.mockResolvedValueOnce([file]);
        const parseEntered = Promise.withResolvers<void>();
        const parseGate = Promise.withResolvers<void>();
        mocks.beforeZipExtract = async (phase) => {
            if (phase === 'header') {
                mocks.beforeZipExtract = null;
                parseEntered.resolve();
                await parseGate.promise;
            }
        };

        const firstImport = runtime.picker.pickAndImportDawProject();
        await parseEntered.promise;

        await expect(runtime.project.newProject('Successor Session', { outgoingProject: 'discard' })).resolves.toBe(
            true
        );
        await recordSuccessorEdit('Successor Master');
        const before = captureAuthority();

        parseGate.resolve();
        await expect(firstImport).resolves.toBe(false);

        expect(captureAuthority()).toEqual(before);
        expect(notifications).toEqual(before.notices);
    });

    it('lets a second pickAndImportDawProject held in pre-save abort the first while paused inside parseDawProject', async () => {
        await seedBaselineProject('Open Baseline', 'Baseline Master');
        const before = captureAuthority();
        const { file: firstFile } = createDawProjectFile(
            'first.dawproject',
            dawProjectBytes('First Stale', 'First Track', true)
        );
        const { file: secondFile } = createDawProjectFile(
            'second.dawproject',
            dawProjectBytes('Second Winner', 'Second Track', false)
        );
        mocks.pickFiles.mockResolvedValueOnce([firstFile]).mockResolvedValueOnce([secondFile]);
        const secondSave = Promise.withResolvers<'save-closed-takes'>();
        mocks.settleOutgoingProject
            .mockResolvedValueOnce('save-closed-takes')
            .mockReturnValueOnce(secondSave.promise);
        const parseEntered = Promise.withResolvers<void>();
        const parseGate = Promise.withResolvers<void>();
        mocks.beforeZipExtract = async (phase) => {
            if (phase === 'header') {
                mocks.beforeZipExtract = null;
                parseEntered.resolve();
                await parseGate.promise;
            }
        };

        const firstImport = runtime.picker.pickAndImportDawProject();
        await parseEntered.promise;

        const secondImport = runtime.picker.pickAndImportDawProject();
        await vi.waitFor(() => expect(mocks.settleOutgoingProject).toHaveBeenCalledTimes(2));

        parseGate.resolve();
        await expect(firstImport).resolves.toBe(false);
        expect(notifications).toEqual([]);
        expect(captureAuthority()).toEqual(before);

        secondSave.resolve('save-closed-takes');
        await expect(secondImport).resolves.toBe(true);

        flushAutomergeStorageWrites();
        expect(runtime.projectStores.projectStore.value?.name).toBe('Second Winner');
        expect(runtime.arrangementStores.trackStore.value?.tracks.map((track) => track.name)).toEqual([
            'Master',
            'Second Track',
        ]);
        expect(runtime.crdt.getCrdtDoc<RootCrdtDoc>('root')?.tracks?.tracks.map((track) => track.name)).toEqual([
            'Master',
            'Second Track',
        ]);
        expect(notifications.map((notice) => [notice.level, notice.message])).toEqual([
            ['success', 'Imported Second Winner (2 tracks)'],
        ]);
    });

    it('refuses a second pickAndImportDawProject without aborting an active replacement committing in replaceProjectData', async () => {
        const { file: firstFile } = createDawProjectFile(
            'first.dawproject',
            dawProjectBytes('First Winner', 'First Track', false)
        );
        const { file: secondFile } = createDawProjectFile(
            'second.dawproject',
            dawProjectBytes('Second Ignored', 'Second Track', false)
        );
        mocks.pickFiles.mockResolvedValueOnce([firstFile]).mockResolvedValueOnce([secondFile]);
        const leaveEntered = Promise.withResolvers<void>();
        const leaveGate = Promise.withResolvers<void>();
        runtime.project.setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: async () => {
                leaveEntered.resolve();
                await leaveGate.promise;
            },
        });

        const firstImport = runtime.picker.pickAndImportDawProject();
        await leaveEntered.promise;
        expect(runtime.projectStores.projectStore.value?.loading).toBe(true);

        mocks.settleOutgoingProject.mockResolvedValueOnce('stay');
        await expect(runtime.picker.pickAndImportDawProject()).resolves.toBe(false);
        expect(mocks.settleOutgoingProject).toHaveBeenCalledTimes(1);

        leaveGate.resolve();
        await expect(firstImport).resolves.toBe(true);

        flushAutomergeStorageWrites();
        expect(runtime.projectStores.projectStore.value).toMatchObject({
            name: 'First Winner',
            initialized: true,
            loading: false,
        });
        expect(runtime.arrangementStores.trackStore.value?.tracks.map((track) => track.name)).toEqual([
            'Master',
            'First Track',
        ]);
        expect(runtime.crdt.getCrdtDoc<RootCrdtDoc>('root')?.tracks?.tracks.map((track) => track.name)).toEqual([
            'Master',
            'First Track',
        ]);
        expect(notifications.map((notice) => [notice.level, notice.message])).toEqual([
            ['success', 'Imported First Winner (2 tracks)'],
        ]);
    });

    it('commits a current valid DAWproject import to CRDT and stores with warning and success notices', async () => {
        const { file } = createDawProjectFile(
            'current.dawproject',
            dawProjectBytes('Current Import', 'Imported Lead', true)
        );
        mocks.pickFiles.mockResolvedValueOnce([file]);

        await expect(runtime.picker.pickAndImportDawProject()).resolves.toBe(true);

        flushAutomergeStorageWrites();
        expect(runtime.projectStores.projectStore.value).toMatchObject({
            name: 'Current Import',
            initialized: true,
            loading: false,
        });
        expect(runtime.arrangementStores.trackStore.value?.tracks.map((track) => track.name)).toEqual([
            'Master',
            'Imported Lead',
        ]);
        expect(runtime.crdt.getCrdtDoc<RootCrdtDoc>('root')?.tracks?.tracks.map((track) => track.name)).toEqual([
            'Master',
            'Imported Lead',
        ]);
        expect(runtime.commandStores.undoHistoryStore.value?.past).toHaveLength(0);
        expect(notifications.map((notice) => notice.level)).toEqual(['warning', 'success']);
        expect(notifications[0]?.message).toContain('Points "Cutoff" on "Imported Lead"');
        expect(notifications[1]?.message).toBe('Imported Current Import (2 tracks)');
    });

    it('imports a DAWproject from the cold start screen without a phantom save', async () => {
        runtime.projectStores.projectStore.set({
            ...runtime.projectStores.defaultProjectStoreState,
            loading: false,
            initialized: false,
        });
        runtime.projectStores.projectLoadFailureStore.set(null);

        const { settleOutgoingProject: actualSettleOutgoingProject } =
            await vi.importActual<typeof import('#/modules/Project/useCases')>('#/modules/Project/useCases');
        mocks.settleOutgoingProject.mockImplementationOnce(actualSettleOutgoingProject);

        const { file } = createDawProjectFile(
            'cold-start.dawproject',
            dawProjectBytes('Cold Start Import', 'Cold Lead')
        );
        mocks.pickFiles.mockResolvedValueOnce([file]);

        await expect(runtime.picker.pickAndImportDawProject()).resolves.toBe(true);

        flushAutomergeStorageWrites();
        expect(mocks.settleOutgoingProject).toHaveBeenCalledOnce();
        expect(mocks.settleOutgoingProject).toHaveBeenCalledWith({ shouldContinue: expect.any(Function) });
        expect(runtime.projectStores.projectStore.value).toMatchObject({
            name: 'Cold Start Import',
            initialized: true,
            loading: false,
        });
        expect(notifications.filter((notice) => notice.level === 'error')).toEqual([]);
        expect(confirms).toEqual([]);
    });

    it('keeps New Session intact without error toasts or confirmUser prompts when real pre-save saveProject is superseded', async () => {
        const { installNativePreparationWorker, holdNextNativePreparation, settleNativePreparationWorkers } =
            await import('#/helpers/__tests__/nativePreparationWorker');
        const { getWorkspaceHandlers } = await import('#/modules/WorkspaceShell/useCases');
        installNativePreparationWorker();
        runtime.commandStores.registerHandlerMap({ saveProject: getWorkspaceHandlers().saveProject });
        try {
            await seedBaselineProject('Open Baseline', 'Baseline Master');
            const { settleOutgoingProject: actualSettleOutgoingProject } =
                await vi.importActual<typeof import('#/modules/Project/useCases')>('#/modules/Project/useCases');
            mocks.settleOutgoingProject.mockImplementationOnce(actualSettleOutgoingProject);

            const hold = holdNextNativePreparation();
            const { file, readBuffer } = createDawProjectFile(
                'stale.dawproject',
                dawProjectBytes('Stale DAWproject', 'Stale Lead', true)
            );
            mocks.pickFiles.mockResolvedValueOnce([file]);

            const pendingImport = runtime.picker.pickAndImportDawProject();
            await hold.requested;

            await expect(runtime.project.newProject('New Session', { outgoingProject: 'discard' })).resolves.toBe(true);
            await recordSuccessorEdit('New Master');
            const before = captureAuthority();

            hold.release();
            await expect(pendingImport).resolves.toBe(false);

            expect(readBuffer).not.toHaveBeenCalled();
            expect(captureAuthority()).toEqual(before);
            expect(runtime.projectStores.projectStore.value?.name).toBe('New Session');
            expect(runtime.arrangementStores.trackStore.value?.tracks.map((track) => track.name)).toEqual([
                'New Master',
            ]);
            expect(notifications.filter((notice) => notice.level === 'error')).toEqual([]);
            expect(confirms).toEqual([]);
        } finally {
            await settleNativePreparationWorkers();
        }
    }, 30_000);
});
