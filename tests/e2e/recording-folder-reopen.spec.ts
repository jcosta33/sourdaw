import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { chromium, devices, type Page } from '@playwright/test';
import { stringify } from 'superjson';

import { expect, test } from './e2eTest';
import {
    hover_track_row,
    launch_new_project,
    setupWorkspace,
    wait_for_launch_first_paint,
    wait_for_workspace_ready,
} from './e2eUtils';
import { installPunchRecordingClockWitness, type DiagnosticWindow } from './punchRecordingClockObserver';

const MAX_BYTES = 262_144;
const PROJECT = 'Recording folder regression';
const MODIFIER = process.platform === 'darwin' ? 'Meta' : 'Control';

type Range = { name: string; start: number; end: number; bytes: number; full: boolean };
type Start = { frame: number; offset: number; samples: number[] };
type Observation = {
    reads: Range[];
    writes: { name: string; bytes: number }[];
    inFlight: number;
    peak: number;
    starts: Start[];
};

test.use({ serviceWorkers: 'block' });

async function observe(page: Page): Promise<void> {
    await page.addInitScript((max) => {
        const evidence: Observation = { reads: [], writes: [], inFlight: 0, peak: 0, starts: [] };
        Reflect.set(window, '__recordingFolderEvidence', evidence);
        const ranges = new WeakMap<Blob, Omit<Range, 'bytes'>>();
        const getFile = FileSystemFileHandle.prototype.getFile;
        FileSystemFileHandle.prototype.getFile = async function () {
            const file = await getFile.call(this);
            if (/^channel\.[a-f0-9]{64}\.f32le$/.test(file.name)) {
                ranges.set(file, { name: file.name, start: 0, end: file.size, full: true });
            }
            return file;
        };
        const slice = Blob.prototype.slice;
        Blob.prototype.slice = function (start, end, contentType) {
            const part = slice.call(this, start, end, contentType);
            const range = ranges.get(this);
            if (range && start !== undefined && end !== undefined) {
                ranges.set(part, { ...range, start, end, full: false });
            }
            return part;
        };
        const arrayBuffer = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = async function () {
            const range = ranges.get(this);
            if (!range) {
                return arrayBuffer.call(this);
            }
            if (range.end - range.start > max) {
                throw new Error('Unbounded PCM read');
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
        const createWritable = FileSystemFileHandle.prototype.createWritable;
        FileSystemFileHandle.prototype.createWritable = async function (...args) {
            const writable = await createWritable.apply(this, args);
            if (!/^channel\.[a-f0-9]{64}\.f32le$/.test(this.name)) {
                return writable;
            }
            const name = this.name;
            const write = writable.write.bind(writable);
            writable.write = async (chunk) => {
                const payload =
                    typeof chunk === 'object' && 'type' in chunk && chunk.type === 'write' && 'data' in chunk
                        ? chunk.data
                        : chunk;
                let size: number | undefined;
                if (payload instanceof Blob) {
                    size = payload.size;
                } else if (ArrayBuffer.isView(payload) || payload instanceof ArrayBuffer) {
                    size = payload.byteLength;
                }
                if (size !== undefined) {
                    if (size > max) {
                        throw new Error('Unbounded PCM write');
                    }
                    evidence.writes.push({ name, bytes: size });
                }
                await write(chunk);
            };
            return writable;
        };
        const start = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...args) {
            const buffer = this.buffer;
            start.apply(this, args);
            if (buffer && buffer === Reflect.get(window, '__recordingFolderBuffer')) {
                const offset = args[1] ?? 0;
                const frame = Math.round(offset * buffer.sampleRate);
                evidence.starts.push({
                    frame,
                    offset,
                    samples: Array.from(buffer.getChannelData(0).subarray(frame, frame + 8)),
                });
            }
        };
    }, MAX_BYTES);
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
                    throw new Error('Dropped folder handle is unavailable');
                }
                const handle = await item.getAsFileSystemHandle();
                if (!handle || handle.kind !== 'directory') {
                    throw new Error('Missing folder handle');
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
    const permission = await page.evaluate(async () => {
        const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
        const read = await handle.queryPermission({ mode: 'read' });
        let write = await handle.queryPermission({ mode: 'readwrite' });
        if (write !== 'granted') {
            write = await handle.requestPermission({ mode: 'readwrite' });
        }
        return { read, write };
    });
    expect(permission).toEqual({ read: 'granted', write: 'granted' });
    await page.locator('#folder-drop').evaluate((element) => element.remove());
}

async function capture(page: Page, trackId: string, install = false) {
    return page.evaluate(
        async ({ id, install }) => {
            const { trackStore } = await import('/src/modules/Arrangement/stores/trackStore.ts');
            const { audioBufferCache } = await import('/src/modules/AudioEngine/stores/audioBufferCache.ts');
            const { projectStore } = await import('/src/modules/Project/stores/projectStore.ts');
            const clip = trackStore.value?.tracks
                .find((track) => track.id === id)
                ?.clips.find((item) => item.type === 'audio' && item.audioBufferId);
            if (!clip || typeof clip.audioBufferId !== 'string') {
                return null;
            }
            const buffer = audioBufferCache.get(clip.audioBufferId);
            if (!buffer) {
                return null;
            }
            if (install) {
                Reflect.set(window, '__recordingFolderBuffer', buffer);
            }
            const projectId = projectStore.value?.projectId;
            if (typeof projectId !== 'string') {
                throw new TypeError('Active project identity is unavailable');
            }
            const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer.getChannelData(0)));
            return {
                projectId,
                clipId: clip.id,
                bufferId: clip.audioBufferId,
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                offsetBeats: clip.audioOffsetBeats ?? 0,
                offsetSeconds: clip.audioOffsetSeconds ?? null,
                channels: buffer.numberOfChannels,
                rate: buffer.sampleRate,
                frames: buffer.length,
                sha256: Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join(''),
            };
        },
        { id: trackId, install }
    );
}

async function clearFallback(page: Page, name: string, projectId: string, trackId: string, clipId: string) {
    await page.goto('/src/modules/CrdtDocument/models/CrdtRootLineage.ts');
    const result = await page.evaluate(
        async ({ name, projectId, trackId, clipId }) => {
            const raw: unknown = JSON.parse(localStorage.getItem('sourdaw-recent-projects') ?? 'null');
            const entries: unknown = typeof raw === 'object' && raw !== null && 'json' in raw ? raw.json : raw;
            if (!Array.isArray(entries)) {
                throw new TypeError('Recent project index is unreadable');
            }
            const entry: unknown = entries.find(
                (candidate: unknown) =>
                    typeof candidate === 'object' &&
                    candidate !== null &&
                    'name' in candidate &&
                    candidate.name === name
            );
            const key =
                typeof entry === 'object' && entry !== null && 'key' in entry && typeof entry.key === 'string'
                    ? entry.key
                    : null;
            if (!key) {
                throw new Error('Recent project missing');
            }
            await new Promise<void>((resolve, reject) => {
                const request = indexedDB.deleteDatabase('sourdaw-crdt-docs');
                request.onsuccess = () => resolve();
                request.onerror = () => reject(new Error('Could not delete CRDT database', { cause: request.error }));
                request.onblocked = () => reject(new Error('CRDT database remains open'));
            });
            async function remove(database: string, store: string, key: string) {
                return new Promise<boolean>((resolve, reject) => {
                    const request = indexedDB.open(database);
                    request.onerror = () => reject(new Error(`Could not open ${database}`, { cause: request.error }));
                    request.onsuccess = () => {
                        const db = request.result;
                        const tx = db.transaction(store, 'readwrite');
                        const objectStore = tx.objectStore(store);
                        objectStore.delete(key);
                        const read = objectStore.get(key);
                        tx.oncomplete = () => {
                            db.close();
                            resolve(read.result === undefined);
                        };
                        tx.onerror = () =>
                            reject(new Error(`Could not delete ${key} from ${database}`, { cause: tx.error }));
                    };
                });
            }
            const fallbackAbsent = await remove('sourdaw-projects', 'projects', key);
            const lastAbsent = await remove('sourdaw-project-directory-bindings', 'directories', 'last');
            const { projectDirectoryBinding } =
                await import('/src/modules/Project/repositories/project/projectDirectoryBinding.ts');
            const binding = await projectDirectoryBinding.loadProjectDirectoryBinding(`recent:${key}`);
            if (!binding || binding.projectId !== projectId) {
                throw new Error('Saved folder binding identity differs');
            }
            const directory = await projectDirectoryBinding.openProjectDirectory(
                binding.root,
                binding.projectId,
                false
            );
            const { projectDirectory } = await import('/src/modules/Project/repositories/project/projectDirectory.ts');
            const content = await projectDirectory.read(directory, binding.projectId);
            const { prepareExternalProjectDocument } =
                await import('/src/modules/CrdtDocument/useCases/prepareExternalProjectDocument.ts');
            const prepared = await prepareExternalProjectDocument(content.document, projectId);
            const tracks = prepared.rootMediaSlots.tracks as {
                tracks: {
                    id: string;
                    clips: { id: string; startBeat: number; audioOffsetBeats?: number; audioOffsetSeconds?: number }[];
                }[];
            };
            const clip = tracks.tracks.find((track) => track.id === trackId)?.clips.find((item) => item.id === clipId);
            if (!clip) {
                throw new Error('Saved document clip missing');
            }
            return {
                fallbackAbsent,
                lastAbsent,
                projectId: binding.projectId,
                startBeat: clip.startBeat,
                offsetBeats: clip.audioOffsetBeats ?? 0,
                offsetSeconds: clip.audioOffsetSeconds ?? null,
            };
        },
        { name, projectId, trackId, clipId }
    );
    expect(result.fallbackAbsent).toBe(true);
    expect(result.lastAbsent).toBe(true);
    expect(result.projectId).toBe(projectId);
    return result;
}

test('records through external folder reopen and plays the located source frames', async ({ baseURL }, testInfo) => {
    test.setTimeout(120_000);
    if (!baseURL) {
        throw new Error('Missing application origin');
    }
    const folder = testInfo.outputPath('external-project-root');
    await mkdir(folder, { recursive: true });
    const context = await chromium.launchPersistentContext(testInfo.outputPath('external-browser-profile'), {
        ...devices['Desktop Chrome'],
        baseURL,
        headless: true,
        serviceWorkers: 'block',
        permissions: ['microphone'],
        args: ['--enable-experimental-web-platform-features'],
    });
    try {
        let page = context.pages()[0] ?? (await context.newPage());
        await observe(page);
        await installPunchRecordingClockWitness(page);
        await setupWorkspace(page, {
            localStorage: [{ name: 'sourdaw-preferences', value: stringify({ autoSave: false }) }],
        });
        await launch_new_project(page);
        await page.getByRole('button', { name: 'Project menu: Untitled Project', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
        await page.locator('input:focus').fill(PROJECT);
        await page.locator('input:focus').press('Enter');
        await page.keyboard.press(`${MODIFIER}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add Audio Track');
        await page.getByRole('option', { name: 'Add Audio Track' }).click();
        const trackId = await page.evaluate(async () => {
            const { trackStore } = await import('/src/modules/Arrangement/stores/trackStore.ts');
            const track = trackStore.value?.tracks.find((item) => item.kind === 'audio');
            if (!track) {
                throw new Error('Audio track was not created');
            }
            return track.id;
        });
        const monitor = page.getByRole('button', { name: /^Input monitoring for Audio 1:/ });
        await hover_track_row(monitor);
        for (let click = 0; click < 3 && !(await monitor.getAttribute('aria-label'))?.endsWith(': Off'); click++) {
            await monitor.click();
        }
        await expect(monitor).toHaveAttribute('aria-label', 'Input monitoring for Audio 1: Off');
        const rate = await page.evaluate(async () => {
            const { getAudioContext, resumeEngine } = await import('/src/modules/AudioEngine/useCases/index.ts');
            await resumeEngine();
            const audio = getAudioContext();
            const media = audio.createMediaStreamDestination();
            const source = audio.createBufferSource();
            const buffer = audio.createBuffer(2, audio.sampleRate * 5, audio.sampleRate);
            for (let channel = 0; channel < 2; channel++) {
                const samples = buffer.getChannelData(channel);
                for (let frame = 0; frame < samples.length; frame++) {
                    const code =
                        Math.imul(frame + (channel + 1) * 6931, 0x85ebca6b) ^ Math.imul(frame + 37, 0x9e3779b1);
                    samples[frame] = ((code >>> 0) / 0xffffffff - 0.5) * 0.6;
                }
            }
            source.buffer = buffer;
            source.loop = true;
            source.connect(media);
            source.start();
            Reflect.set(window, '__recordingFolderInput', { source, media });
            navigator.mediaDevices.getUserMedia = async () => media.stream.clone();
            return audio.sampleRate;
        });
        expect(rate).toBe(48_000);
        await hover_track_row(page.getByTestId(`track-arm-${trackId}`));
        await page.getByTestId(`track-arm-${trackId}`).click();
        await expect(page.getByTestId(`track-arm-${trackId}`)).toHaveAttribute('aria-label', /^Disarm /);
        await page.getByTestId('transport-record').click();
        await expect(page.getByTestId('transport-record')).toHaveAttribute('aria-pressed', 'true');
        await expect
            .poll(
                async () => {
                    return page.evaluate(
                        () => (window as DiagnosticWindow).__readPunchRecordingClock?.().recording?.publishedFrames ?? 0
                    );
                },
                { timeout: 30_000 }
            )
            .toBeGreaterThan(8 * rate);
        await page.getByTestId('transport-stop').click();
        await expect(page.getByTestId('transport-record')).toHaveAttribute('aria-pressed', 'false');
        await expect.poll(() => capture(page, trackId), { timeout: 40_000 }).not.toBeNull();
        const stopped = await capture(page, trackId);
        if (!stopped) {
            throw new Error('Recorded clip is missing');
        }
        expect(stopped.channels).toBe(1);
        expect(stopped.frames).toBeGreaterThan(8 * rate);
        await page.getByTestId(`track-arm-${trackId}`).click();
        await grantFolder(page, folder);
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: /^Save(?: |$)/ }).click();
        const committed = join(folder, 'projects', stopped.projectId);
        const manifestPath = join(committed, 'manifest.json');
        await expect
            .poll(
                () =>
                    readFile(manifestPath, 'utf8')
                        .then(Boolean)
                        .catch(() => false),
                { timeout: 40_000 }
            )
            .toBe(true);
        await expect(page.getByTitle('Unsaved changes')).toHaveCount(0, { timeout: 40_000 });
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        expect(manifest.format).toBe('sourdaw-project-directory-v1');
        const entry = manifest.pcm.find((item: { bufferId: string }) => item.bufferId === stopped.bufferId);
        expect(entry.sampleRate).toBe(rate);
        expect(entry.channels).toHaveLength(1);
        const disk = await readFile(join(committed, entry.channels[0].path));
        const digest = createHash('sha256').update(disk).digest('hex');
        expect(disk.length).toBe(stopped.frames * 4);
        expect(digest).toBe(stopped.sha256);
        expect(entry.channels[0].sha256).toBe(`sha256:${digest}`);
        const writes = await page.evaluate(
            () => (Reflect.get(window, '__recordingFolderEvidence') as Observation).writes
        );
        expect(writes.length).toBeGreaterThan(3);
        expect(writes.reduce((sum, item) => sum + item.bytes, 0)).toBe(disk.length);
        expect(writes.every((item) => item.name === basename(entry.channels[0].path) && item.bytes <= MAX_BYTES)).toBe(
            true
        );
        await page.close();
        page = await context.newPage();
        const savedClip = await clearFallback(page, PROJECT, stopped.projectId, trackId, stopped.clipId);
        expect(savedClip.startBeat).toBe(stopped.startBeat);
        expect(savedClip.offsetBeats).toBe(stopped.offsetBeats);
        expect(savedClip.offsetSeconds).toBe(stopped.offsetSeconds);
        await observe(page);
        await page.goto('/');
        await wait_for_launch_first_paint(page);
        await page.getByRole('button', { name: `Open recent project ${PROJECT}`, exact: true }).click();
        await wait_for_workspace_ready(page);
        await expect(page.getByTestId('project-name')).toHaveText(PROJECT);
        await expect.poll(() => capture(page, trackId), { timeout: 40_000 }).not.toBeNull();
        const reopened = await capture(page, trackId, true);
        expect(reopened).toEqual(stopped);
        if (!reopened) {
            throw new Error('Reopened clip missing');
        }
        await expect
            .poll(() =>
                page.evaluate(async (projectId) => {
                    const { projectStore } = await import('/src/modules/Project/stores/projectStore.ts');
                    const project = projectStore.value;
                    return project?.projectId === projectId && project.initialized && !project.loading;
                }, stopped.projectId)
            )
            .toBe(true);
        const evidence = await page.evaluate(() => Reflect.get(window, '__recordingFolderEvidence') as Observation);
        expect(evidence.peak).toBe(1);
        expect(evidence.inFlight).toBe(0);
        const windowsPerPass = Math.ceil(disk.length / MAX_BYTES);
        expect(windowsPerPass).toBeGreaterThan(3);
        expect(evidence.reads).toHaveLength(2 * windowsPerPass);
        for (let pass = 0; pass < 2; pass++) {
            const reads = evidence.reads.slice(pass * windowsPerPass, (pass + 1) * windowsPerPass);
            const expected = Array.from({ length: windowsPerPass }, (_, index) => {
                const start = index * MAX_BYTES;
                const end = Math.min(start + MAX_BYTES, disk.length);
                return { name: basename(entry.channels[0].path), start, end, bytes: end - start, full: false };
            });
            expect(reads).toEqual(expected);
            expect(reads.reduce((sum, part) => sum + part.bytes, 0)).toBe(disk.length);
        }
        const view = await page.evaluate(async () => {
            const { timelineViewStore } = await import('/src/modules/Arrangement/stores/timelineViewStore.ts');
            const { transportStore } = await import('/src/modules/Transport/stores/transportStore.ts');
            const { tempoMapStore } = await import('/src/modules/Transport/stores/tempoMapStore.ts');
            if (!transportStore.value) {
                throw new Error('Transport is unavailable');
            }
            return {
                ...timelineViewStore.value,
                tempo: transportStore.value.tempo,
                changes: tempoMapStore.value?.changes,
            };
        });
        expect(view.tempo).toBe(120);
        expect(view.changes).toEqual([]);
        const ruler = page.getByLabel('Beat ruler', { exact: true });
        const bounds = await ruler.boundingBox();
        if (!bounds) {
            throw new Error('Beat ruler is missing');
        }
        const x = (reopened.startBeat + 8) * (view.pixelsPerBeat ?? 12) - (view.scrollX ?? 0);
        expect(x).toBeGreaterThan(3);
        expect(x).toBeLessThan(bounds.width - 3);
        await ruler.click({ position: { x, y: Math.round(bounds.height / 2) } });
        const seek = await page.evaluate(async () => {
            const { transportStore } = await import('/src/modules/Transport/stores/transportStore.ts');
            if (!transportStore.value) {
                throw new Error('Transport is unavailable');
            }
            return transportStore.value.playheadPosition;
        });
        expect(Math.abs(seek - (savedClip.startBeat + 8))).toBeLessThan(0.3);
        const expectedFrame = Math.round(
            (((seek - savedClip.startBeat) * 60) / 120 +
                (savedClip.offsetSeconds ?? (savedClip.offsetBeats * 60) / 120)) *
                rate
        );
        expect(expectedFrame).toBeGreaterThan(0);
        expect(expectedFrame + 9).toBeLessThan(stopped.frames);
        const windowAt = (frame: number) =>
            Array.from({ length: 8 }, (_, index) => disk.readFloatLE((frame + index) * 4));
        const reference = windowAt(expectedFrame);
        expect(reference.some((sample) => sample !== 0)).toBe(true);
        expect(windowAt(expectedFrame - 1)).not.toEqual(reference);
        expect(windowAt(expectedFrame + 1)).not.toEqual(reference);
        await page.getByTestId('transport-play').click({ timeout: 12_000 });
        await expect
            .poll(
                () =>
                    page.evaluate(
                        () => (Reflect.get(window, '__recordingFolderEvidence') as Observation).starts.length
                    ),
                { timeout: 12_000 }
            )
            .toBeGreaterThan(0);
        const starts = await page.evaluate(
            () => (Reflect.get(window, '__recordingFolderEvidence') as Observation).starts
        );
        await page.getByTestId('transport-stop').click();
        expect(starts[0].frame).toBe(expectedFrame);
        expect(starts[0].samples).toEqual(reference);
        await testInfo.attach('recording-folder-pcm', {
            body: JSON.stringify({
                expectedFrame,
                seek,
                start: starts[0],
                previous: windowAt(expectedFrame - 1),
                reference,
                next: windowAt(expectedFrame + 1),
                writes,
                reads: evidence.reads,
            }),
            contentType: 'application/json',
        });
    } finally {
        await context.close();
    }
});
