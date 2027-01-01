import { expect } from './e2eTest';

import type { Page } from '@playwright/test';

const WAV_HEADER_BYTES = 58;
const MAX_PCM_READ_BYTES = 256 * 1024;

type PcmWindow = { name: string; start: number; end: number };
type BackingReads = {
    snapshots: { name: string; bytes: number }[];
    reads: (PcmWindow & { bytes: number })[];
    maxInFlight: number;
};

type BackingWindow = Window & { __punchRecordingBacking?: BackingReads };

export async function installPunchRecordingBackingObserver(page: Page): Promise<() => number> {
    let guardedWorkers = 0;
    await page.route(
        (url) => url.pathname.endsWith('/workers/recordingWorker.ts') && url.searchParams.has('worker_file'),
        async (route) => {
            const response = await route.fetch();
            const guard = `
                const originalRecordingGetFile = FileSystemFileHandle.prototype.getFile;
                FileSystemFileHandle.prototype.getFile = function () {
                    if (this.name.startsWith('rec-tmp-')) {
                        throw new Error('The recording worker must not read its OPFS backing');
                    }
                    return originalRecordingGetFile.call(this);
                };
            `;
            await route.fulfill({ response, body: guard + (await response.text()) });
            guardedWorkers++;
        }
    );
    await page.addInitScript(
        ({ headerBytes, readLimit }) => {
            const backing: BackingReads = { snapshots: [], reads: [], maxInFlight: 0 };
            (window as BackingWindow).__punchRecordingBacking = backing;
            const snapshots = new WeakMap<Blob, string>();
            const windows = new WeakMap<Blob, PcmWindow>();
            let readsInFlight = 0;
            const getFile = FileSystemFileHandle.prototype.getFile;
            FileSystemFileHandle.prototype.getFile = async function () {
                const file = await getFile.call(this);
                if (/^rec-tmp-.+\.pcm$/.test(this.name)) {
                    snapshots.set(file, this.name);
                    backing.snapshots.push({ name: this.name, bytes: file.size });
                }
                return file;
            };
            const slice = Blob.prototype.slice;
            Blob.prototype.slice = function (start, end, contentType) {
                const name = snapshots.get(this);
                if (!name) {
                    return slice.call(this, start, end, contentType);
                }
                const isHeaderRead = start === 0 && end === headerBytes && end <= this.size;
                const isPcmRead =
                    start !== undefined &&
                    end !== undefined &&
                    start >= headerBytes &&
                    end > start &&
                    end <= this.size &&
                    end - start <= readLimit;
                if (start === undefined || end === undefined || (!isHeaderRead && !isPcmRead)) {
                    throw new Error(`Recording OPFS slice exceeds its PCM window: ${String(start)}..${String(end)}`);
                }
                const window = slice.call(this, start, end, contentType);
                windows.set(window, { name, start, end });
                return window;
            };
            const arrayBuffer = Blob.prototype.arrayBuffer;
            Blob.prototype.arrayBuffer = function () {
                if (snapshots.has(this)) {
                    throw new Error('Whole recording OPFS read');
                }
                const window = windows.get(this);
                if (!window) {
                    return arrayBuffer.call(this);
                }
                readsInFlight++;
                backing.maxInFlight = Math.max(backing.maxInFlight, readsInFlight);
                return arrayBuffer
                    .call(this)
                    .then((bytes) => {
                        backing.reads.push({ ...window, bytes: bytes.byteLength });
                        return bytes;
                    })
                    .finally(() => {
                        readsInFlight--;
                    });
            };
        },
        { headerBytes: WAV_HEADER_BYTES, readLimit: MAX_PCM_READ_BYTES }
    );
    return () => guardedWorkers;
}

export async function assertPunchRecordingBackingReads(
    page: Page,
    name: string,
    frames: number,
    channels: 1 | 2 = 1
): Promise<BackingReads> {
    const backing = await page.evaluate(() => {
        const reads = (window as BackingWindow).__punchRecordingBacking;
        if (!reads) {
            throw new Error('The recording backing read witness was not installed');
        }
        return reads;
    });
    const endOfPcm = WAV_HEADER_BYTES + frames * channels * Float32Array.BYTES_PER_ELEMENT;
    expect(backing.snapshots).toEqual([{ name, bytes: endOfPcm }]);
    expect(backing.maxInFlight).toBe(1);
    const expected: BackingReads['reads'] = [{ name, start: 0, end: WAV_HEADER_BYTES, bytes: WAV_HEADER_BYTES }];
    for (let start = WAV_HEADER_BYTES; start < endOfPcm; start += MAX_PCM_READ_BYTES) {
        const end = Math.min(start + MAX_PCM_READ_BYTES, endOfPcm);
        expected.push({ name, start, end, bytes: end - start });
    }
    expect(backing.reads).toEqual(expected);
    expect(backing.reads.length).toBeGreaterThan(2);
    return backing;
}

export async function storedPunchRecordingPcm(page: Page, bufferId: string) {
    return page.evaluate(async (id) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('sourdaw-audio');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () =>
                reject(new Error('Opening the saved PCM database failed', { cause: request.error }));
        });
        try {
            type StoredPcm = { sampleRate: number; numberOfChannels: number; channelData: Float32Array[] };
            const stored = await new Promise<StoredPcm | undefined>((resolve, reject) => {
                const request = db.transaction('buffers', 'readonly').objectStore('buffers').get(id);
                request.onsuccess = () => resolve(request.result as StoredPcm | undefined);
                request.onerror = () => reject(new Error('Reading the saved PCM failed', { cause: request.error }));
            });
            const pcm = stored?.channelData[0];
            if (!stored || !pcm || stored.numberOfChannels !== 1 || stored.channelData.length !== 1) {
                throw new Error(`The persisted mono recording ${id} is unavailable`);
            }
            const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength).slice();
            const digest = await crypto.subtle.digest('SHA-256', bytes);
            return {
                sampleRate: stored.sampleRate,
                frames: pcm.length,
                channels: stored.numberOfChannels,
                sha256: Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join(''),
            };
        } finally {
            db.close();
        }
    }, bufferId);
}
