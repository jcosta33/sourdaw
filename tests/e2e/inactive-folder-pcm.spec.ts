import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { chromium, devices, type Page } from '@playwright/test';
import { stringify } from 'superjson';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace, wait_for_launch_first_paint, wait_for_workspace_ready } from './e2eUtils';

const PROJECT = 'Inactive folder PCM';
const WINDOW = 256 * 1024;

type Evidence = {
    reads: { name: string; start: number; end: number; bytes: number }[];
    allocations: { channels: number; frames: number; rate: number }[];
    inFlight: number;
    peak: number;
    starts: { frame: number; channels: number[][] }[];
};

async function observe(page: Page): Promise<void> {
    await page.addInitScript((limit) => {
        const evidence: Evidence = { reads: [], allocations: [], starts: [], inFlight: 0, peak: 0 };
        Reflect.set(window, '__inactivePcmEvidence', evidence);
        const ranges = new WeakMap<Blob, { name: string; start: number; end: number }>();
        const getFile = FileSystemFileHandle.prototype.getFile;
        FileSystemFileHandle.prototype.getFile = async function () {
            const file = await getFile.call(this);
            if (/^channel\.[a-f0-9]{64}\.f32le$/.test(file.name)) {
                ranges.set(file, { name: file.name, start: 0, end: file.size });
            }
            return file;
        };
        const slice = Blob.prototype.slice;
        Blob.prototype.slice = function (start, end, type) {
            const part = slice.call(this, start, end, type);
            const range = ranges.get(this);
            if (range && start !== undefined && end !== undefined) {
                ranges.set(part, { name: range.name, start, end });
            }
            return part;
        };
        const arrayBuffer = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = async function () {
            const range = ranges.get(this);
            if (!range) {
                return arrayBuffer.call(this);
            }
            if (range.end - range.start > limit) {
                throw new Error('Unbounded folder PCM read');
            }
            evidence.peak = Math.max(evidence.peak, ++evidence.inFlight);
            try {
                const bytes = await arrayBuffer.call(this);
                evidence.reads.push({ ...range, bytes: bytes.byteLength });
                return bytes;
            } finally {
                evidence.inFlight--;
            }
        };
        const createBuffer = BaseAudioContext.prototype.createBuffer;
        BaseAudioContext.prototype.createBuffer = function (channels, frames, rate) {
            const result = createBuffer.call(this, channels, frames, rate);
            evidence.allocations.push({ channels, frames, rate });
            return result;
        };
        const start = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...args) {
            const buffer = this.buffer;
            start.apply(this, args);
            if (buffer && buffer === Reflect.get(window, '__inactivePcmTarget')) {
                const frame = Math.round((args[1] ?? 0) * buffer.sampleRate);
                evidence.starts.push({
                    frame,
                    channels: Array.from({ length: buffer.numberOfChannels }, (_, channel) =>
                        Array.from(buffer.getChannelData(channel).subarray(frame, frame + 8))
                    ),
                });
            }
        };
    }, WINDOW);
}

async function grantFolder(page: Page, folder: string): Promise<void> {
    await page.evaluate(() => {
        const target = document.createElement('div');
        target.id = 'folder-drop';
        target.dataset.status = 'waiting';
        target.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:white';
        target.ondragover = (event) => event.preventDefault();
        target.ondrop = (event) => {
            event.preventDefault();
            void (async () => {
                const canGetFileSystemHandle = (
                    candidate: DataTransferItem
                ): candidate is DataTransferItem & { getAsFileSystemHandle(): Promise<FileSystemHandle | null> } =>
                    'getAsFileSystemHandle' in candidate && typeof candidate.getAsFileSystemHandle === 'function';
                const item = Array.from(event.dataTransfer?.items ?? []).find((candidate) => candidate.kind === 'file');
                if (!item || !canGetFileSystemHandle(item)) {
                    throw new Error('Folder drop did not provide a handle');
                }
                const handle = await item.getAsFileSystemHandle();
                if (!handle || handle.kind !== 'directory') {
                    throw new Error('Folder drop was not a directory');
                }
                Object.defineProperty(window, 'showDirectoryPicker', { configurable: true, value: async () => handle });
                target.dataset.status = 'captured';
            })().catch(() => {
                target.dataset.status = 'failed';
            });
        };
        document.body.append(target);
    });
    const session = await page.context().newCDPSession(page);
    try {
        const data = { items: [], files: [folder], dragOperationsMask: 1 };
        for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
            await session.send('Input.dispatchDragEvent', { type, x: 80, y: 80, data });
        }
        await expect(page.locator('#folder-drop')).toHaveAttribute('data-status', 'captured');
    } finally {
        await session.detach();
    }
    expect(
        await page.evaluate(async () => {
            const root = await window.showDirectoryPicker({ mode: 'readwrite' });
            let permission = await root.queryPermission({ mode: 'readwrite' });
            if (permission !== 'granted') {
                permission = await root.requestPermission({ mode: 'readwrite' });
            }
            return permission;
        })
    ).toBe('granted');
    await page.locator('#folder-drop').evaluate((element) => element.remove());
}

async function removeFallback(
    page: Page,
    ids: { monoId: string; stereoId: string }
): Promise<{ ids: string[]; absentStores: string[] }> {
    await page.goto('/src/modules/CrdtDocument/models/CrdtRootLineage.ts');
    return page.evaluate(
        async ({ name, monoId, stereoId }) => {
            const raw: unknown = JSON.parse(localStorage.getItem('sourdaw-recent-projects') ?? 'null');
            const entries: unknown = typeof raw === 'object' && raw !== null && 'json' in raw ? raw.json : raw;
            if (!Array.isArray(entries)) {
                throw new TypeError('Recent index unavailable');
            }
            const entry: unknown = entries.find(
                (item: unknown) => typeof item === 'object' && item !== null && 'name' in item && item.name === name
            );
            if (!entry || typeof entry !== 'object' || !('key' in entry) || typeof entry.key !== 'string') {
                throw new Error('Recent key unavailable');
            }
            await new Promise<void>((resolve, reject) => {
                const request = indexedDB.deleteDatabase('sourdaw-crdt-docs');
                request.onsuccess = () => resolve();
                request.onerror = () => reject(new Error('IndexedDB request failed', { cause: request.error }));
                request.onblocked = () => reject(new Error('CRDT database remains open'));
            });
            async function remove(database: string, store: string, key: string) {
                await new Promise<void>((resolve, reject) => {
                    const request = indexedDB.open(database);
                    request.onerror = () => reject(new Error('IndexedDB request failed', { cause: request.error }));
                    request.onsuccess = () => {
                        const db = request.result;
                        const tx = db.transaction(store, 'readwrite');
                        const objectStore = tx.objectStore(store);
                        objectStore.delete(key);
                        const after = objectStore.get(key);
                        tx.oncomplete = () => {
                            db.close();
                            if (after.result !== undefined) {
                                reject(new Error(`Fallback ${key} was not removed`));
                                return;
                            }
                            resolve();
                        };
                        tx.onerror = () => reject(new Error('IndexedDB transaction failed', { cause: tx.error }));
                    };
                });
            }
            await remove('sourdaw-projects', 'projects', entry.key);
            await remove('sourdaw-project-directory-bindings', 'directories', 'last');
            await new Promise<void>((resolve, reject) => {
                const request = indexedDB.open('sourdaw-audio');
                request.onerror = () => reject(new Error('IndexedDB request failed', { cause: request.error }));
                request.onsuccess = () => {
                    const db = request.result;
                    const tx = db.transaction(['buffers', 'bufferMeta'], 'readwrite');
                    const checks: IDBRequest<unknown>[] = [];
                    for (const storeName of ['buffers', 'bufferMeta']) {
                        const store = tx.objectStore(storeName);
                        for (const id of [monoId, stereoId]) {
                            store.delete(id);
                            checks.push(store.get(id));
                        }
                    }
                    tx.oncomplete = () => {
                        db.close();
                        if (checks.some((check) => check.result !== undefined)) {
                            reject(new Error('Prior fixture PCM row remains'));
                            return;
                        }
                        resolve();
                    };
                    tx.onerror = () => reject(new Error('IndexedDB transaction failed', { cause: tx.error }));
                };
            });
            return { ids: [monoId, stereoId], absentStores: ['buffers', 'bufferMeta'] };
        },
        { name: PROJECT, ...ids }
    );
}

test('reopens inactive folder PCM and plays it after switching arrangements', async ({ baseURL }, testInfo) => {
    test.setTimeout(180_000);
    if (!baseURL) {
        throw new Error('Missing application origin');
    }
    const folder = testInfo.outputPath('external-project-root');
    await mkdir(folder, { recursive: true });
    const context = await chromium.launchPersistentContext(testInfo.outputPath('browser-profile'), {
        ...devices['Desktop Chrome'],
        baseURL,
        headless: true,
        serviceWorkers: 'block',
        args: ['--enable-experimental-web-platform-features'],
    });
    try {
        let page = context.pages()[0] ?? (await context.newPage());
        await setupWorkspace(page, {
            localStorage: [{ name: 'sourdaw-preferences', value: stringify({ autoSave: false }) }],
        });
        await launch_new_project(page);
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
        await page.locator('input:focus').fill(PROJECT);
        await page.locator('input:focus').press('Enter');
        const fixture = await page.evaluate(async () => {
            const arrangement = await import('/src/modules/Arrangement/useCases/index.ts');
            const { trackStore } = await import('/src/modules/Arrangement/stores/trackStore.ts');
            const { arrangementStore } = await import('/src/modules/Project/stores/arrangementStore.ts');
            const { projectStore } = await import('/src/modules/Project/stores/projectStore.ts');
            const { duplicateArrangement } =
                await import('/src/modules/Project/useCases/arrangement/duplicateArrangement.ts');
            const { executeAppAction } = await import('/src/modules/Command/useCases/index.ts');
            const { getAudioContext } = await import('/src/modules/AudioEngine/useCases/index.ts');
            const rate = getAudioContext().sampleRate;
            if (rate !== 48_000) {
                throw new Error(`Expected 48000 Hz test context, got ${rate}`);
            }
            function wave(frames: number, channels: number, name: string): File {
                const bytes = new ArrayBuffer(44 + frames * channels * 2);
                const view = new DataView(bytes);
                const ascii = (offset: number, text: string) => {
                    for (let i = 0; i < text.length; i++) {
                        view.setUint8(offset + i, text.charCodeAt(i));
                    }
                };
                ascii(0, 'RIFF');
                view.setUint32(4, bytes.byteLength - 8, true);
                ascii(8, 'WAVE');
                ascii(12, 'fmt ');
                view.setUint32(16, 16, true);
                view.setUint16(20, 1, true);
                view.setUint16(22, channels, true);
                view.setUint32(24, rate, true);
                view.setUint32(28, rate * channels * 2, true);
                view.setUint16(32, channels * 2, true);
                view.setUint16(34, 16, true);
                ascii(36, 'data');
                view.setUint32(40, frames * channels * 2, true);
                for (let frame = 0; frame < frames; frame++) {
                    for (let channel = 0; channel < channels; channel++) {
                        view.setInt16(
                            44 + (frame * channels + channel) * 2,
                            ((frame * (channel ? 53 : 31) + channel * 97) % 30001) - 15000,
                            true
                        );
                    }
                }
                return new File([bytes], name, { type: 'audio/wav' });
            }
            for (const file of [wave(131_091, 1, 'shared.wav'), wave(196_615, 2, 'inactive.wav')]) {
                if ((await arrangement.importAudioFile(file, { shouldContinue: () => true })) !== 'completed') {
                    throw new Error('Audio import failed');
                }
            }
            const clips = trackStore.value?.tracks.flatMap((track) => track.clips) ?? [];
            const monoId = clips[0]?.audioBufferId;
            const stereoId = clips[1]?.audioBufferId;
            const originalId = arrangementStore.value?.activeArrangementId;
            const projectId = projectStore.value?.projectId;
            if (!monoId || !stereoId || !originalId || !projectId) {
                throw new Error('Fixture identities unavailable');
            }
            duplicateArrangement(originalId, 'Active without stereo');
            const { flushAutomergeStorageWrites } = await import('/src/infra/store/storage/createAutomergeStorage.ts');
            flushAutomergeStorageWrites();
            const copy = trackStore.value?.tracks
                .flatMap((track) => track.clips)
                .find((clip) => clip.audioBufferId === stereoId);
            if (!copy) {
                throw new Error('Duplicated stereo clip missing');
            }
            await executeAppAction({ type: 'removeClip', payload: { clipId: copy.id, ripple: false } });
            return { monoId, stereoId, originalId, projectId };
        });
        await grantFolder(page, folder);
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: /^Save(?: |$)/ }).click();
        const projectPath = join(folder, 'projects', fixture.projectId);
        await expect
            .poll(
                () =>
                    readFile(join(projectPath, 'manifest.json'), 'utf8')
                        .then(Boolean)
                        .catch(() => false),
                { timeout: 40_000 }
            )
            .toBe(true);
        await expect(page.getByTitle('Unsaved changes')).toHaveCount(0, { timeout: 40_000 });
        const manifest = JSON.parse(await readFile(join(projectPath, 'manifest.json'), 'utf8'));
        const entry = manifest.pcm.find((item: { bufferId: string }) => item.bufferId === fixture.stereoId);
        expect(entry.channels).toHaveLength(2);
        const monoEntry = manifest.pcm.find((item: { bufferId: string }) => item.bufferId === fixture.monoId);
        expect(monoEntry.channels).toHaveLength(1);
        expect(monoEntry.channels[0].path).toMatch(/^pcm\/channel\.[a-f0-9]{64}\.f32le$/);
        const monoDisk = await readFile(join(projectPath, monoEntry.channels[0].path));
        expect(monoDisk.length).toBe(131_091 * 4);
        expect(`sha256:${createHash('sha256').update(monoDisk).digest('hex')}`).toBe(monoEntry.channels[0].sha256);
        const disk: Buffer[] = [];
        for (const channel of entry.channels) {
            expect(channel.path).toMatch(/^pcm\/channel\.[a-f0-9]{64}\.f32le$/);
            const bytes = await readFile(join(projectPath, channel.path));
            expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(channel.sha256);
            expect(bytes.length).toBe(196_615 * 4);
            disk.push(bytes);
        }
        await page.close();
        page = await context.newPage();
        const coldCleanup = await removeFallback(page, fixture);
        await observe(page);
        await page.goto('/');
        await wait_for_launch_first_paint(page);
        await page.getByRole('button', { name: `Open recent project ${PROJECT}`, exact: true }).click();
        await wait_for_workspace_ready(page);
        await expect(page.getByTestId('project-name')).toHaveText(PROJECT);
        await expect
            .poll(() =>
                page.evaluate(async () => {
                    const { projectStore } = await import('/src/modules/Project/stores/projectStore.ts');
                    return projectStore.value?.initialized === true && projectStore.value.loading === false;
                })
            )
            .toBe(true);
        const cold = await page.evaluate(async ({ monoId, stereoId }) => {
            const { audioBufferCache } = await import('/src/modules/AudioEngine/stores/audioBufferCache.ts');
            return {
                mono: !!audioBufferCache.get(monoId),
                stereo: !!audioBufferCache.get(stereoId),
                evidence: Reflect.get(window, '__inactivePcmEvidence') as Evidence,
            };
        }, fixture);
        expect(cold.mono).toBe(true);
        expect(cold.stereo).toBe(false);
        expect(cold.evidence.peak).toBe(1);
        expect(cold.evidence.inFlight).toBe(0);
        expect(
            cold.evidence.allocations.filter(
                (item) => item.channels === 1 && item.frames === 131_091 && item.rate === 48_000
            )
        ).toHaveLength(1);
        expect(
            cold.evidence.allocations.filter(
                (item) => item.channels === 2 && item.frames === 196_615 && item.rate === 48_000
            )
        ).toHaveLength(0);
        for (const channel of entry.channels) {
            const name = basename(channel.path);
            const windows = Array.from({ length: Math.ceil(channel.byteLength / WINDOW) }, (_, index) => {
                const start = index * WINDOW;
                const end = Math.min(start + WINDOW, channel.byteLength);
                return { name, start, end, bytes: end - start };
            });
            expect(cold.evidence.reads.filter((item) => item.name === name)).toEqual([...windows, ...windows]);
        }
        await page.evaluate(async (monoId) => {
            const { audioBufferCache } = await import('/src/modules/AudioEngine/stores/audioBufferCache.ts');
            const buffer = audioBufferCache.get(monoId);
            if (!buffer) {
                throw new Error('Active mono PCM unavailable');
            }
            Reflect.set(window, '__inactivePcmTarget', buffer);
            Reflect.set(window, '__inactivePcmSharedMono', buffer);
        }, fixture.monoId);
        await page.getByTestId('transport-play').click();
        await expect
            .poll(() => page.evaluate(() => (Reflect.get(window, '__inactivePcmEvidence') as Evidence).starts.length), {
                timeout: 12_000,
            })
            .toBeGreaterThan(0);
        const monoStart = await page.evaluate(
            () => (Reflect.get(window, '__inactivePcmEvidence') as Evidence).starts[0]
        );
        const monoWindow = (frame: number) =>
            Array.from({ length: 8 }, (_, index) => monoDisk.readFloatLE((frame + index) * 4));
        expect(monoStart.frame).toBeGreaterThanOrEqual(0);
        expect(monoStart.frame + 9).toBeLessThan(131_091);
        expect(monoStart.channels).toEqual([monoWindow(monoStart.frame)]);
        expect(monoWindow(monoStart.frame + 1)).not.toEqual(monoWindow(monoStart.frame));
        await page.getByTestId('transport-stop').click();
        await page.evaluate(() => {
            (Reflect.get(window, '__inactivePcmEvidence') as Evidence).starts.length = 0;
        });
        await page.getByTestId('project-name').click();
        const selector = page.getByRole('menuitem', { name: /^Arrangement: / });
        await expect(selector).toHaveText(/Active without stereo/);
        await selector.click();
        await page.getByRole('menu', { name: 'Arrangement menu' }).getByText('Arrangement 1').click();
        await expect(selector).toHaveText(/Arrangement 1/);
        await page.keyboard.press('Escape');
        const placed = await page.evaluate(async ({ stereoId, monoId }) => {
            const { trackStore } = await import('/src/modules/Arrangement/stores/trackStore.ts');
            const { audioBufferCache } = await import('/src/modules/AudioEngine/stores/audioBufferCache.ts');
            const { timelineViewStore } = await import('/src/modules/Arrangement/stores/timelineViewStore.ts');
            const { transportStore } = await import('/src/modules/Transport/stores/transportStore.ts');
            const { tempoMapStore } = await import('/src/modules/Transport/stores/tempoMapStore.ts');
            const clip = trackStore.value?.tracks
                .flatMap((track) => track.clips)
                .find((item) => item.audioBufferId === stereoId);
            const buffer = audioBufferCache.get(stereoId);
            if (!clip || !buffer) {
                throw new Error('Switched stereo PCM unavailable');
            }
            Reflect.set(window, '__inactivePcmTarget', buffer);
            return {
                startBeat: clip.startBeat,
                offsetBeats: clip.audioOffsetBeats ?? 0,
                offsetSeconds: clip.audioOffsetSeconds ?? null,
                rate: buffer.sampleRate,
                view: timelineViewStore.value,
                tempo: transportStore.value?.tempo,
                changes: tempoMapStore.value?.changes,
                sharedMono: audioBufferCache.get(monoId) === Reflect.get(window, '__inactivePcmSharedMono'),
            };
        }, fixture);
        expect(placed.sharedMono).toBe(true);
        expect(placed.tempo).toBe(120);
        expect(placed.changes).toEqual([]);
        const ruler = page.getByLabel('Beat ruler', { exact: true });
        const bounds = await ruler.boundingBox();
        if (!bounds) {
            throw new Error('Beat ruler missing');
        }
        const x = (placed.startBeat + 2) * (placed.view?.pixelsPerBeat ?? 12) - (placed.view?.scrollX ?? 0);
        expect(x).toBeGreaterThan(3);
        expect(x).toBeLessThan(bounds.width - 3);
        await ruler.click({ position: { x, y: Math.round(bounds.height / 2) } });
        const seek = await page.evaluate(
            async () =>
                (await import('/src/modules/Transport/stores/transportStore.ts')).transportStore.value!.playheadPosition
        );
        const expectedFrame = Math.round(
            (((seek - placed.startBeat) * 60) / 120 + (placed.offsetSeconds ?? (placed.offsetBeats * 60) / 120)) *
                placed.rate
        );
        expect(expectedFrame).toBeGreaterThan(0);
        expect(expectedFrame + 9).toBeLessThan(196_615);
        const windowAt = (bytes: Buffer, frame: number) =>
            Array.from({ length: 8 }, (_, index) => bytes.readFloatLE((frame + index) * 4));
        const expected = disk.map((bytes) => windowAt(bytes, expectedFrame));
        for (const bytes of disk) {
            expect(windowAt(bytes, expectedFrame - 1)).not.toEqual(windowAt(bytes, expectedFrame));
            expect(windowAt(bytes, expectedFrame + 1)).not.toEqual(windowAt(bytes, expectedFrame));
        }
        await page.getByTestId('transport-play').click();
        await expect
            .poll(() => page.evaluate(() => (Reflect.get(window, '__inactivePcmEvidence') as Evidence).starts.length), {
                timeout: 12_000,
            })
            .toBeGreaterThan(0);
        const evidence = await page.evaluate(() => Reflect.get(window, '__inactivePcmEvidence') as Evidence);
        expect(evidence.reads).toEqual(cold.evidence.reads);
        expect(
            evidence.allocations.filter(
                (item) => item.channels === 2 && item.frames === 196_615 && item.rate === 48_000
            )
        ).toHaveLength(1);
        expect(evidence.starts[0]).toEqual({ frame: expectedFrame, channels: expected });
        await page.getByTestId('transport-stop').click();
        await testInfo.attach('inactive-folder-pcm', {
            body: JSON.stringify({
                fixture,
                coldCleanup,
                cold,
                monoHash: monoEntry.channels[0].sha256,
                monoStart,
                diskHashes: entry.channels.map((channel: { sha256: string }) => channel.sha256),
                tempo: placed.tempo,
                tempoChanges: placed.changes,
                sharedMono: placed.sharedMono,
                seek,
                expectedFrame,
                expected,
                evidence,
            }),
            contentType: 'application/json',
        });
    } finally {
        await context.close();
    }
});
