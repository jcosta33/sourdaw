import { type BrowserContext, type Page } from '@playwright/test';

import { chooseProjectDirectory } from './chosenProjectDirectory';
import { expect, test } from './e2eTest';

import type { ConfirmPayload, NotifyPayload, PromptPayload } from '../../src/utils/Notification/notificationEventBus';

const MODULE_DOCUMENT = '/src/modules/Project/useCases/projectPersistence/saveProject/saveProject.ts';
const PROJECT_AUDIO_STORAGE_LOCK_NAME = 'sourdaw:project-audio-storage';
const PROJECT_DATABASE_NAME = 'sourdaw-projects';
const AUDIO_DATABASE_NAME = 'sourdaw-audio';
const CRDT_DATABASE_NAME = 'sourdaw-crdt-docs';
const CREATED_AT = 1_700_000_000_000;
const PCM_WORDS = [0, 16_384, -16_384, 0];
const SAVE_FAILURE_NOTIFICATION = {
    message: 'Save failed — your latest changes could not be persisted.',
    level: 'error' as const,
};

async function openRealm(context: BrowserContext): Promise<Page> {
    const page = await context.newPage();
    await page.goto(MODULE_DOCUMENT);
    return page;
}

async function deleteDatabase(page: Page, name: string): Promise<void> {
    await page.evaluate(async (databaseName) => {
        await new Promise<void>((resolve, reject) => {
            const request = indexedDB.deleteDatabase(databaseName);
            request.addEventListener('success', () => resolve(), { once: true });
            request.addEventListener(
                'error',
                () => reject(request.error ?? new Error(`Deleting ${databaseName} failed`)),
                { once: true }
            );
            request.addEventListener('blocked', () => reject(new Error(`Deleting ${databaseName} was blocked`)), {
                once: true,
            });
        });
    }, name);
}

async function clearStorage(page: Page): Promise<void> {
    await page.evaluate(() => localStorage.clear());
    for (const name of [PROJECT_DATABASE_NAME, AUDIO_DATABASE_NAME, CRDT_DATABASE_NAME]) {
        await deleteDatabase(page, name);
    }
}

async function configureNotificationCapture(page: Page): Promise<void> {
    await page.evaluate(async () => {
        const [{ createEventBus }, { setNotificationEventBus }] = await Promise.all([
            import('/src/infra/events/createEventBus.ts'),
            import('/src/utils/Notification/notificationEventBus.ts'),
        ]);
        type NotificationEvents = {
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        };
        const eventBus = createEventBus<NotificationEvents>();
        const notifications: NotificationEvents['ui.notify'][] = [];
        eventBus.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        setNotificationEventBus(eventBus);
        Reflect.set(globalThis, '__sourdawNotifications', notifications);
    });
}

async function readNotifications(page: Page): Promise<ReadonlyArray<{ message: string; level: string }>> {
    return page.evaluate(() => {
        const notifications = Reflect.get(globalThis, '__sourdawNotifications');
        return Array.isArray(notifications) ? notifications : [];
    });
}

async function initializeProjectWithAudio(page: Page): Promise<{ bufferId: string; decodedPcm: number[] }> {
    await configureNotificationCapture(page);
    return page.evaluate(
        async ({ createdAt, pcmWords }) => {
            const [
                audio,
                arrangement,
                project,
                projectStores,
                arrangementStores,
                crdt,
                helpers,
                metadata,
                collaboration,
                command,
                workspace,
            ] = await Promise.all([
                import('/src/modules/AudioEngine/useCases/index.ts'),
                import('/src/modules/Arrangement/useCases/index.ts'),
                import('/src/modules/Project/useCases/index.ts'),
                import('/src/modules/Project/stores/index.ts'),
                import('/src/modules/Arrangement/stores/index.ts'),
                import('/src/modules/CrdtDocument/useCases/index.ts'),
                import('/src/modules/Project/useCases/projectPersistence/helpers/resetModuleStoresToDefault.ts'),
                import('/src/modules/Project/useCases/createFreshProjectMetadata.ts'),
                import('/src/modules/Collaboration/useCases/index.ts'),
                import('/src/modules/Command/stores/index.ts'),
                import('/src/modules/WorkspaceShell/useCases/index.ts'),
            ]);
            const [
                { registerProjectSlotProjections },
                { registerProjectLifecycle },
                { registerDeviceEnginePorts },
                { registerSupportingServicePorts },
                { registerKernelPorts },
                { registerCommandPorts },
            ] = await Promise.all([
                import('/src/app/registerProjectSlotProjections.ts'),
                import('/src/app/registerProjectLifecycle.ts'),
                import('/src/app/registerDeviceEnginePorts.ts'),
                import('/src/app/registerSupportingServicePorts.ts'),
                import('/src/app/registerKernelPorts.ts'),
                import('/src/app/registerCommandPorts.ts'),
            ]);

            await audio.restoreCachedAudioBuffersFromIdb({ audioContext: audio.audioEngine.context });
            arrangement.setArrangementEventBus({ emit: () => Promise.resolve() });
            command.clearHandlerRegistry();
            command.registerHandlerMap(arrangement.getArrangementHandlers());
            command.registerHandlerMap({ saveProject: workspace.getWorkspaceHandlers().saveProject });
            crdt.registerCrdtStorageRuntime();
            registerProjectSlotProjections();
            registerProjectLifecycle();
            registerDeviceEnginePorts();
            registerSupportingServicePorts();
            registerKernelPorts();
            registerCommandPorts();
            collaboration.configureCollaborationAssetOwner({ captureOwnerId: project.getDurableProjectOwnerId });
            project.setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
            crdt.resetCrdtProjectAuthority('Native audio ownership');
            helpers.resetModuleStoresToDefault();
            projectStores.projectStore.set({
                ...metadata.createFreshProjectMetadata({
                    name: 'Native audio ownership',
                    loading: false,
                    initialized: true,
                }),
                createdAt,
                updatedAt: createdAt,
                dirty: true,
            });

            const sampleRate = audio.audioEngine.context.sampleRate;
            const bytesPerSample = Int16Array.BYTES_PER_ELEMENT;
            const bytes = new ArrayBuffer(44 + pcmWords.length * bytesPerSample);
            const view = new DataView(bytes);
            const writeAscii = (offset: number, value: string): void => {
                for (let index = 0; index < value.length; index++) {
                    view.setUint8(offset + index, value.charCodeAt(index));
                }
            };
            writeAscii(0, 'RIFF');
            view.setUint32(4, bytes.byteLength - 8, true);
            writeAscii(8, 'WAVE');
            writeAscii(12, 'fmt ');
            view.setUint32(16, 16, true);
            view.setUint16(20, 1, true);
            view.setUint16(22, 1, true);
            view.setUint32(24, sampleRate, true);
            view.setUint32(28, sampleRate * bytesPerSample, true);
            view.setUint16(32, bytesPerSample, true);
            view.setUint16(34, 16, true);
            writeAscii(36, 'data');
            view.setUint32(40, pcmWords.length * bytesPerSample, true);
            for (const [index, sample] of pcmWords.entries()) {
                view.setInt16(44 + index * bytesPerSample, sample, true);
            }
            const file = new File([bytes], 'native-ownership.wav', { type: 'audio/wav' });
            const outcome = await arrangement.importAudioFile(file, { shouldContinue: () => true });
            if (outcome !== 'completed') {
                throw new Error(`Audio import ended with ${outcome}`);
            }
            const bufferId = arrangementStores.trackStore.value?.tracks.flatMap((track) => track.clips)[0]
                ?.audioBufferId;
            if (!bufferId) {
                throw new Error('The production import did not publish an audio clip');
            }
            const cachedBuffer = audio.getCachedAudioBuffer({ bufferId });
            if (!cachedBuffer) {
                throw new Error('The production import did not retain the decoded audio buffer');
            }
            const decodedPcm = Array.from(cachedBuffer.getChannelData(0));
            if (
                decodedPcm.length !== pcmWords.length ||
                decodedPcm.some((sample) => !Number.isFinite(sample)) ||
                !decodedPcm.some((sample) => sample > 0) ||
                !decodedPcm.some((sample) => sample < 0)
            ) {
                throw new Error('The decoded PCM did not contain four finite frames with both polarities');
            }
            Reflect.set(globalThis, '__sourdawNativeAudioBufferId', bufferId);
            return { bufferId, decodedPcm };
        },
        { createdAt: CREATED_AT, pcmWords: PCM_WORDS }
    );
}

async function initializeEmptyCollector(page: Page): Promise<void> {
    await page.evaluate(async () => {
        const [projectStores, arrangementStores, metadata, crdt] = await Promise.all([
            import('/src/modules/Project/stores/index.ts'),
            import('/src/modules/Arrangement/stores/index.ts'),
            import('/src/modules/Project/useCases/createFreshProjectMetadata.ts'),
            import('/src/modules/CrdtDocument/useCases/index.ts'),
        ]);
        if (crdt.getCrdtDocIds().length > 0) {
            throw new Error('The empty collector fixture requires a fresh realm without CRDT authority');
        }
        // Leave the CRDT storage runtime unregistered: these empty projections
        // describe only this collector and must never replace the saved root.
        projectStores.projectStore.set(
            metadata.createFreshProjectMetadata({ name: 'Empty audio collector', loading: false, initialized: true })
        );
        arrangementStores.trackStore.set({ tracks: [], selectedTrackId: null });
        projectStores.arrangementStore.set({ arrangements: [], activeArrangementId: 'empty-collector' });
        projectStores.projectLoadFailureStore.set(null);
    });
}

async function loadSavedProjectInFreshRealm(
    context: BrowserContext,
    bufferId: string,
    decodedPcm: readonly number[]
): Promise<void> {
    const loader = await openRealm(context);
    try {
        await configureNotificationCapture(loader);
        const restored = await loader.evaluate(
            async ({ createdAt }) => {
                const [audio, arrangement, project, arrangementStores, crdt, helpers, collaboration, command] =
                    await Promise.all([
                        import('/src/modules/AudioEngine/useCases/index.ts'),
                        import('/src/modules/Arrangement/useCases/index.ts'),
                        import('/src/modules/Project/useCases/index.ts'),
                        import('/src/modules/Arrangement/stores/index.ts'),
                        import('/src/modules/CrdtDocument/useCases/index.ts'),
                        import('/src/modules/Project/useCases/projectPersistence/helpers/resetModuleStoresToDefault.ts'),
                        import('/src/modules/Collaboration/useCases/index.ts'),
                        import('/src/modules/Command/stores/index.ts'),
                    ]);
                const [
                    { registerProjectSlotProjections },
                    { registerProjectLifecycle },
                    { registerDeviceEnginePorts },
                    { registerSupportingServicePorts },
                    { registerKernelPorts },
                    { registerCommandPorts },
                ] = await Promise.all([
                    import('/src/app/registerProjectSlotProjections.ts'),
                    import('/src/app/registerProjectLifecycle.ts'),
                    import('/src/app/registerDeviceEnginePorts.ts'),
                    import('/src/app/registerSupportingServicePorts.ts'),
                    import('/src/app/registerKernelPorts.ts'),
                    import('/src/app/registerCommandPorts.ts'),
                ]);

                arrangement.setArrangementEventBus({ emit: () => Promise.resolve() });
                command.clearHandlerRegistry();
                command.registerHandlerMap(arrangement.getArrangementHandlers());
                crdt.registerCrdtStorageRuntime();
                registerProjectSlotProjections();
                registerProjectLifecycle();
                registerDeviceEnginePorts();
                registerSupportingServicePorts();
                registerKernelPorts();
                registerCommandPorts();
                collaboration.configureCollaborationAssetOwner({ captureOwnerId: project.getDurableProjectOwnerId });
                project.setProjectIdentityTransitionDependencies({
                    leaveCollaborationSession: () => Promise.resolve(),
                });
                crdt.resetCrdtProjectAuthority('Native audio ownership reopen');
                helpers.resetModuleStoresToDefault();

                const outcome = await project.loadRecentProject(project.getProjectSnapshotKey(createdAt));
                const clip = arrangementStores.trackStore.value?.tracks
                    .flatMap((track) => track.clips)
                    .find((candidate) => candidate.type === 'audio');
                const restoredBufferId = clip?.audioBufferId;
                if (restoredBufferId === undefined) {
                    throw new Error('The loaded project did not restore an audio clip reference');
                }
                const restoredBuffer = audio.getCachedAudioBuffer({ bufferId: restoredBufferId });
                return {
                    outcome,
                    clipBufferId: restoredBufferId,
                    pcm: restoredBuffer ? Array.from(restoredBuffer.getChannelData(0)) : null,
                };
            },
            { createdAt: CREATED_AT }
        );
        expect(restored.outcome).toBe('committed');
        expect(restored.clipBufferId).toBe(bufferId);
        expect(restored.pcm).toEqual(decodedPcm);
        expect(await readNotifications(loader)).not.toContainEqual(SAVE_FAILURE_NOTIFICATION);
    } finally {
        await loader.close();
    }
}

async function saveProject(page: Page): Promise<boolean> {
    return page.evaluate(async () => {
        const { saveProject } = await import('/src/modules/Project/useCases/index.ts');
        return saveProject();
    });
}

async function collectWithRealProvider(page: Page): Promise<number> {
    return page.evaluate(async () => {
        const [audio, project] = await Promise.all([
            import('/src/modules/AudioEngine/useCases/index.ts'),
            import('/src/modules/Project/useCases/index.ts'),
        ]);
        audio.configureDurableAudioBufferOwnership(project.collectDurableOwnedAudioBufferIds);
        return audio.garbageCollectCachedAudioBuffersBySize({ maxSizeBytes: 0 });
    });
}

async function beginCollectionWithCapturedRealCensus(page: Page): Promise<readonly string[]> {
    return page.evaluate(async () => {
        const [audio, project] = await Promise.all([
            import('/src/modules/AudioEngine/useCases/index.ts'),
            import('/src/modules/Project/useCases/index.ts'),
        ]);
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
            release = resolve;
        });
        let observed!: (ids: readonly string[]) => void;
        const censusObserved = new Promise<readonly string[]>((resolve) => {
            observed = resolve;
        });
        audio.configureDurableAudioBufferOwnership(async () => {
            const census = await project.collectDurableOwnedAudioBufferIds();
            observed(census.ids);
            await released;
            return census;
        });
        Reflect.set(globalThis, '__sourdawReleaseNativeCensus', release);
        Reflect.set(
            globalThis,
            '__sourdawPendingNativeCollection',
            audio.garbageCollectCachedAudioBuffersBySize({ maxSizeBytes: 0 })
        );
        return censusObserved;
    });
}

async function releaseCollection(page: Page): Promise<number> {
    return page.evaluate(async () => {
        const release = Reflect.get(globalThis, '__sourdawReleaseNativeCensus') as (() => void) | undefined;
        const pending = Reflect.get(globalThis, '__sourdawPendingNativeCollection') as Promise<number> | undefined;
        if (!release || !pending) {
            throw new Error('No captured native ownership census is pending');
        }
        release();
        return pending;
    });
}

async function beginSaveWaitingForLock(page: Page): Promise<void> {
    await page.evaluate(async (lockName) => {
        const { saveProject } = await import('/src/modules/Project/useCases/index.ts');
        // A property, not a local: the `finally` callback sets it while the loop awaits.
        const save = { settled: false };
        const pending = saveProject().finally(() => {
            save.settled = true;
        });
        Reflect.set(globalThis, '__sourdawPendingNativeSave', pending);
        for (;;) {
            const state = await navigator.locks.query();
            if (state.pending?.some((lock) => lock.name === lockName)) {
                return;
            }
            if (save.settled) {
                throw new Error('Production save settled before waiting for project audio storage admission');
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
    }, PROJECT_AUDIO_STORAGE_LOCK_NAME);
}

async function finishPendingSave(page: Page): Promise<boolean> {
    return page.evaluate(async () => {
        const pending = Reflect.get(globalThis, '__sourdawPendingNativeSave') as Promise<boolean> | undefined;
        if (!pending) {
            throw new Error('No native save is pending');
        }
        return pending;
    });
}

async function readDurableProjectAudio(page: Page, bufferId: string): Promise<{ json: string | null; pcm: number[] }> {
    return page.evaluate(
        async ({ createdAt, id, audioDatabaseName }) => {
            const project = await import('/src/modules/Project/useCases/index.ts');
            const { readNamedProjectJson } =
                await import('/src/modules/Project/repositories/project/readNamedProjectJson.ts');
            const json = await readNamedProjectJson(project.getProjectSnapshotKey(createdAt));
            const pcm = await new Promise<number[]>((resolve, reject) => {
                const open = indexedDB.open(audioDatabaseName);
                open.addEventListener('error', () => reject(open.error ?? new Error('Opening audio storage failed')), {
                    once: true,
                });
                open.addEventListener(
                    'success',
                    () => {
                        const database = open.result;
                        const transaction = database.transaction('buffers', 'readonly');
                        const request = transaction.objectStore('buffers').get(id);
                        let samples: number[] = [];
                        request.addEventListener('success', () => {
                            const value: unknown = request.result;
                            let channelData: unknown;
                            if (value !== null && typeof value === 'object') {
                                channelData = Reflect.get(value, 'channelData');
                            }
                            const channel = Array.isArray(channelData) ? channelData[0] : undefined;
                            if (Object.prototype.toString.call(channel) === '[object Float32Array]') {
                                let length: unknown;
                                if (channel !== null && typeof channel === 'object') {
                                    length = Reflect.get(channel, 'length');
                                }
                                if (typeof length === 'number') {
                                    samples = Array.from({ length }, (_, index) => {
                                        const sample = Reflect.get(channel, String(index));
                                        return typeof sample === 'number' ? sample : Number.NaN;
                                    });
                                }
                            }
                        });
                        transaction.addEventListener(
                            'complete',
                            () => {
                                database.close();
                                resolve(samples);
                            },
                            { once: true }
                        );
                        transaction.addEventListener(
                            'abort',
                            () => reject(transaction.error ?? new Error('Reading audio storage was aborted')),
                            { once: true }
                        );
                    },
                    { once: true }
                );
            });
            return { json, pcm };
        },
        { createdAt: CREATED_AT, id: bufferId, audioDatabaseName: AUDIO_DATABASE_NAME }
    );
}

async function requireHydratableDurableProjectAudio(page: Page, bufferId: string, json: string | null): Promise<void> {
    if (json === null) {
        throw new Error('The successful save did not publish a named project snapshot');
    }
    const serializedAudioBufferId = await page.evaluate(
        async ({ json: serializedJson }) => {
            const { isHydratableProjectData } =
                await import('/src/modules/Project/useCases/projectPersistence/helpers/isHydratableProjectData.ts');
            const parsed: unknown = JSON.parse(serializedJson);
            if (!isHydratableProjectData(parsed)) {
                throw new Error('The successful save did not publish a hydratable project snapshot');
            }
            const audioClip = parsed.arrangement.tracks
                .flatMap((track) => track.clips)
                .find(
                    (clip) => clip.type === 'audio' && (clip.bufferId !== undefined || clip.audioBufferId !== undefined)
                );
            return audioClip?.bufferId ?? audioClip?.audioBufferId ?? null;
        },
        { json }
    );
    expect(serializedAudioBufferId).toBe(bufferId);
    const ownedBufferIds = await page.evaluate(async () => {
        const project = await import('/src/modules/Project/useCases/index.ts');
        return (await project.collectDurableOwnedAudioBufferIds()).ids;
    });
    expect(ownedBufferIds).toContain(bufferId);
}

async function holdNativeLock(page: Page): Promise<void> {
    await page.evaluate(async (lockName) => {
        let acquired!: () => void;
        const admission = new Promise<void>((resolve) => {
            acquired = resolve;
        });
        void navigator.locks.request(lockName, { mode: 'exclusive' }, async () => {
            acquired();
            await new Promise(() => undefined);
        });
        await admission;
    }, PROJECT_AUDIO_STORAGE_LOCK_NAME);
}

test.describe('project audio ownership with native IndexedDB and Web Locks', () => {
    test('save-first collection preserves the real named snapshot and PCM', async ({ context }) => {
        const saver = await openRealm(context);
        const collector = await openRealm(context);
        await clearStorage(saver);
        const { bufferId, decodedPcm } = await initializeProjectWithAudio(saver);
        await initializeEmptyCollector(collector);
        await chooseProjectDirectory(saver);

        await expect(saveProject(saver)).resolves.toBe(true);
        await expect(collectWithRealProvider(collector)).resolves.toBe(0);

        const durable = await readDurableProjectAudio(collector, bufferId);
        expect(durable.json).toContain(bufferId);
        await requireHydratableDurableProjectAudio(collector, bufferId, durable.json);
        expect(durable.pcm).toEqual(decodedPcm);
        await loadSavedProjectInFreshRealm(context, bufferId, decodedPcm);
    });

    test('collection-first admission never publishes a named snapshot without exact PCM', async ({ context }) => {
        const saver = await openRealm(context);
        const collector = await openRealm(context);
        await clearStorage(saver);
        const { bufferId, decodedPcm } = await initializeProjectWithAudio(saver);
        await initializeEmptyCollector(collector);

        await expect(beginCollectionWithCapturedRealCensus(collector)).resolves.toEqual([]);
        await beginSaveWaitingForLock(saver);
        const collectedCount = await releaseCollection(collector);
        const saved = await finishPendingSave(saver);

        const durable = await readDurableProjectAudio(collector, bufferId);
        if (saved) {
            expect(durable.json).toContain(bufferId);
            await requireHydratableDurableProjectAudio(collector, bufferId, durable.json);
            expect(durable.pcm).toEqual(decodedPcm);
            expect(await readNotifications(saver)).not.toContainEqual(SAVE_FAILURE_NOTIFICATION);
            await loadSavedProjectInFreshRealm(context, bufferId, decodedPcm);
            return;
        }
        expect(collectedCount).toBeGreaterThan(0);
        expect(durable.json).toBeNull();
        expect(durable.pcm).toEqual([]);
        expect(await readNotifications(saver)).toEqual([SAVE_FAILURE_NOTIFICATION]);
    });

    test('closing a native lock-holder realm releases queued admission', async ({ context }) => {
        const waiter = await openRealm(context);
        const holder = await openRealm(context);
        await holdNativeLock(holder);
        const admitted = waiter.evaluate(async () => {
            const { withProjectAudioStorageLock } = await import('/src/infra/storage/withProjectAudioStorageLock.ts');
            return withProjectAudioStorageLock(async () => 'admitted');
        });

        await expect
            .poll(async () => {
                const state = await waiter.evaluate(async () => navigator.locks.query());
                return state.pending?.some((lock) => lock.name === PROJECT_AUDIO_STORAGE_LOCK_NAME);
            })
            .toBe(true);
        await holder.close();

        await expect(admitted).resolves.toBe('admitted');
    });
});
