import { describe, expect, it, vi } from 'vitest';

import { isProjectVersionTooNewError } from '../../../models/ProjectVersionError';
import { projectDirectory, type ProjectDirectoryHandle } from '../projectDirectory';

class MemoryDirectory implements ProjectDirectoryHandle {
    readonly files = new Map<string, Uint8Array>();
    readonly directories = new Map<string, MemoryDirectory>();
    failCloseName: string | null = null;
    corruptCloseName: string | null = null;
    sliceable = true;
    readonly closed: string[] = [];
    readonly aborted: string[] = [];
    abortFailure?: { name: string; error: Error };
    beforeWrite?: (name: string, offset: number) => Promise<void>;
    onSnapshotSize?: (name: string) => void;
    backingRead?: (name: string, start: number, end: number) => Promise<number | void>;

    async getFileHandle(name: string, options?: { create?: boolean }) {
        if (!this.files.has(name)) {
            if (!options?.create) {
                throw new DOMException('Missing file', 'NotFoundError');
            }
            this.files.set(name, new Uint8Array());
        }
        return {
            getFile: async () => {
                const snapshot = Uint8Array.from(this.files.get(name) ?? []);
                const read = async (start: number, end: number) => {
                    const actualEnd = (await this.backingRead?.(name, start, end)) ?? end;
                    return snapshot.slice(start, actualEnd).buffer;
                };
                const file = { arrayBuffer: () => read(0, snapshot.byteLength) };
                if (!this.sliceable) {
                    return file;
                }
                const onSnapshotSize = this.onSnapshotSize;
                return {
                    ...file,
                    get size() {
                        onSnapshotSize?.(name);
                        return snapshot.byteLength;
                    },
                    slice: (start: number, end: number) => ({ arrayBuffer: () => read(start, end) }),
                };
            },
            createWritable: async () => {
                const pending: Uint8Array[] = [];
                let length = 0;
                return {
                    write: async (bytes: Uint8Array) => {
                        await this.beforeWrite?.(name, length);
                        pending.push(Uint8Array.from(bytes));
                        length += bytes.byteLength;
                    },
                    close: async () => {
                        this.closed.push(name);
                        if (name === this.failCloseName) {
                            throw new DOMException('Quota', 'QuotaExceededError');
                        }
                        const result = new Uint8Array(length);
                        let offset = 0;
                        for (const chunk of pending) {
                            result.set(chunk, offset);
                            offset += chunk.byteLength;
                        }
                        if (name === this.corruptCloseName && result.length > 0) {
                            result[result.length - 1] = (result.at(-1) ?? 0) ^ 1;
                        }
                        this.files.set(name, result);
                    },
                    abort: async () => {
                        this.aborted.push(name);
                        if (this.abortFailure?.name === name) {
                            throw this.abortFailure.error;
                        }
                        pending.length = 0;
                    },
                };
            },
        };
    }

    async removeEntry(name: string): Promise<void> {
        if (!this.files.delete(name)) {
            throw new DOMException('Missing file', 'NotFoundError');
        }
    }

    async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<MemoryDirectory> {
        const existing = this.directories.get(name);
        if (existing) {
            return existing;
        }
        if (!options?.create) {
            throw new DOMException('Missing directory', 'NotFoundError');
        }
        const directory = new MemoryDirectory();
        this.directories.set(name, directory);
        return directory;
    }
}

async function hash(bytes: Uint8Array): Promise<string> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await crypto.subtle.digest('SHA-256', copy);
    return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

async function write(
    directory: MemoryDirectory,
    projectId: string,
    document: string,
    media: ReadonlyMap<string, Blob> = new Map(),
    pcm: ReadonlyMap<string, AudioBuffer> = new Map(),
    isCurrent: () => boolean = () => true
) {
    return projectDirectory.write({
        directory,
        projectId,
        document: new TextEncoder().encode(document),
        snapshot: JSON.stringify({ name: document }),
        media,
        unavailableOriginals: [],
        pcm,
        isCurrent,
    });
}

function makePcm(samples = new Float32Array([0.25, -0.5]), channels = [samples], sampleRate = 48_000): AudioBuffer {
    return {
        duration: samples.length / sampleRate,
        length: samples.length,
        numberOfChannels: channels.length,
        sampleRate,
        getChannelData: (channel) => channels[channel]!,
        copyFromChannel: (target, channel, start = 0) =>
            target.set(channels[channel]!.subarray(start, start + target.length)),
        copyToChannel: (source, channel, start = 0) => channels[channel]!.set(source, start),
    };
}

function createPcm(channelCount: number, length: number, sampleRate: number): AudioBuffer {
    const channels = Array.from({ length: channelCount }, () => new Float32Array(length));
    return makePcm(channels[0], channels, sampleRate);
}

const WINDOW_BYTES = 256 * 1024;
const WINDOW_FRAMES = WINDOW_BYTES / Float32Array.BYTES_PER_ELEMENT;

function longPcm(sign: number): Float32Array<ArrayBuffer> {
    return Float32Array.from({ length: WINDOW_FRAMES * 2 + 5 }, (_, index) => (sign * (index % 61)) / 64);
}

describe('project directory manifest commit', () => {
    const projectId = '00000000-0000-4000-8000-000000000001';

    it('commits exact raw bytes, immutable document content and a cold readable manifest', async () => {
        const directory = new MemoryDirectory();
        const raw = new TextEncoder().encode('original compressed media');
        const assetHash = await hash(raw);
        const manifest = await write(directory, projectId, 'first', new Map([[assetHash, new Blob([raw])]]));
        const cold = await projectDirectory.read(directory, projectId);
        expect(cold.manifest).toEqual(manifest);
        expect(Array.from(cold.media.get(assetHash) ?? [])).toEqual(Array.from(raw));
        expect(new TextDecoder().decode(cold.document)).toBe('first');
        expect(directory.files.has(manifest.document.path)).toBe(true);
    });

    it('retains the previous valid generation when the manifest close fails', async () => {
        const directory = new MemoryDirectory();
        const first = await write(directory, projectId, 'first');
        directory.failCloseName = 'manifest.json';
        await expect(write(directory, projectId, 'second')).rejects.toThrow('Quota');
        const cold = await projectDirectory.read(directory, projectId);
        expect(cold.manifest.generation).toBe(first.generation);
        expect(new TextDecoder().decode(cold.document)).toBe('first');
    });

    it.each([
        ['interrupted write', 'Quota', [0, WINDOW_BYTES]],
        ['superseded save', 'Project changed', [0]],
        ['changed source', 'changed while staging', [0, WINDOW_BYTES, WINDOW_BYTES * 2]],
    ])('aborts new PCM after a %s and can retry the intended hash', async (failure, message, expectedOffsets) => {
        const directory = new MemoryDirectory();
        const first = await write(directory, projectId, 'first', new Map(), new Map([['older', makePcm()]]));
        const second = await write(directory, projectId, 'second', new Map(), new Map([['current', makePcm()]]));
        const currentManifest = directory.files.get('manifest.json');
        const previousManifest = directory.files.get('manifest.previous.json');
        const pcm = await directory.getDirectoryHandle('pcm');
        const samples = longPcm(1);
        const original = Float32Array.from(samples);
        const bytes = new Uint8Array(original.buffer);
        const hashValue = await hash(bytes);
        const name = `channel.${hashValue.slice(7)}.f32le`;
        const audio = new Map([['take', makePcm(samples)]]);
        let current = true;
        const attemptedOffsets: number[] = [];
        pcm.beforeWrite = async (writing, offset) => {
            expect(writing).toBe(name);
            expect(pcm.files.get(name)?.byteLength).toBe(0);
            attemptedOffsets.push(offset);
            if (failure === 'interrupted write' && offset === WINDOW_BYTES) {
                throw new DOMException('Quota', 'QuotaExceededError');
            }
            if (failure === 'superseded save') {
                current = false;
            }
            if (failure === 'changed source' && offset === 0) {
                samples[WINDOW_FRAMES] = -0.125;
            }
        };

        await expect(write(directory, projectId, 'candidate', new Map(), audio, () => current)).rejects.toThrow(
            message
        );
        expect(attemptedOffsets).toEqual(expectedOffsets);
        expect(pcm.aborted).toContain(name);
        expect(pcm.closed).not.toContain(name);
        expect(pcm.files.has(name)).toBe(false);
        expect(directory.files.get('manifest.json')).toBe(currentManifest);
        expect(directory.files.get('manifest.previous.json')).toBe(previousManifest);
        expect((await projectDirectory.read(directory, projectId)).manifest.generation).toBe(second.generation);

        pcm.beforeWrite = undefined;
        samples.set(original);
        const retried = await write(directory, projectId, 'candidate', new Map(), audio);
        expect(retried.pcm[0]?.channels).toEqual([
            { path: `pcm/${name}`, sha256: hashValue, byteLength: bytes.length },
        ]);
        expect(await hash(pcm.files.get(name)!)).toBe(hashValue);
        expect((await projectDirectory.read(directory, projectId)).manifest.generation).toBe(retried.generation);
        directory.files.set('manifest.json', new TextEncoder().encode('invalid current manifest'));
        expect((await projectDirectory.read(directory, projectId)).manifest.generation).toBe(second.generation);
        if (!previousManifest || !currentManifest) {
            throw new Error('Expected two committed manifests before the failed Save');
        }
        directory.files.set('manifest.previous.json', previousManifest);
        expect((await projectDirectory.read(directory, projectId)).manifest.generation).toBe(first.generation);
    });

    it('keeps an uncertain new PCM entry and reports both failures when abort rejects', async () => {
        const directory = new MemoryDirectory();
        const previous = await write(directory, projectId, 'previous', new Map(), new Map([['take', makePcm()]]));
        const manifestBefore = directory.files.get('manifest.json');
        const pcm = await directory.getDirectoryHandle('pcm');
        const samples = longPcm(1);
        const digest = await hash(new Uint8Array(samples.buffer));
        const name = `channel.${digest.slice(7)}.f32le`;
        const writeError = new DOMException('Quota', 'QuotaExceededError');
        const abortError = new DOMException('Writer did not confirm abort', 'InvalidStateError');
        pcm.beforeWrite = async (writing, offset) => {
            if (writing === name && offset === WINDOW_BYTES) {
                throw writeError;
            }
        };
        pcm.abortFailure = { name, error: abortError };

        await expect(
            write(directory, projectId, 'candidate', new Map(), new Map([['take', makePcm(samples)]]))
        ).rejects.toMatchObject({
            name: 'AggregateError',
            errors: [writeError, abortError],
            cause: abortError,
        });
        expect(pcm.aborted).toContain(name);
        expect(pcm.closed).not.toContain(name);
        expect(pcm.files.get(name)?.byteLength).toBe(0);
        expect(directory.files.get('manifest.json')).toBe(manifestBefore);
        expect((await projectDirectory.read(directory, projectId)).manifest.generation).toBe(previous.generation);
    });

    it('rejects a wrong same-length stored digest and refuses to replace the existing content', async () => {
        const directory = new MemoryDirectory();
        const previous = await write(directory, projectId, 'previous');
        const pcm = await directory.getDirectoryHandle('pcm');
        const samples = longPcm(1);
        const digest = await hash(new Uint8Array(samples.buffer));
        const name = `channel.${digest.slice(7)}.f32le`;
        const audio = new Map([['take', makePcm(samples)]]);
        pcm.corruptCloseName = name;
        await expect(write(directory, projectId, 'candidate', new Map(), audio)).rejects.toThrow(
            'failed verification after write'
        );
        const wrong = pcm.files.get(name);
        expect(wrong?.byteLength).toBe(samples.byteLength);
        expect(await hash(wrong!)).not.toBe(digest);
        expect(pcm.closed).toEqual([name]);
        expect((await projectDirectory.read(directory, projectId)).manifest.generation).toBe(previous.generation);
        pcm.corruptCloseName = null;

        await expect(write(directory, projectId, 'candidate', new Map(), audio)).rejects.toThrow(
            'Existing project content differs'
        );
        expect(pcm.closed).toEqual([name]);
        expect(pcm.files.get(name)).toBe(wrong);
        expect((await projectDirectory.read(directory, projectId)).manifest.generation).toBe(previous.generation);
    });

    it('refuses a pre-existing empty PCM file without removing it', async () => {
        const directory = new MemoryDirectory();
        const previous = await write(directory, projectId, 'previous');
        const pcm = await directory.getDirectoryHandle('pcm');
        const samples = longPcm(1);
        const digest = await hash(new Uint8Array(samples.buffer));
        const name = `channel.${digest.slice(7)}.f32le`;
        const empty = new Uint8Array();
        pcm.files.set(name, empty);

        await expect(
            write(directory, projectId, 'candidate', new Map(), new Map([['take', makePcm(samples)]]))
        ).rejects.toThrow('Existing project content differs');
        expect(pcm.files.get(name)).toBe(empty);
        expect(pcm.closed).toEqual([]);
        expect(pcm.aborted).toEqual([]);
        expect((await projectDirectory.read(directory, projectId)).manifest.generation).toBe(previous.generation);
    });

    it('keeps the last valid PCM generation as the fallback when saving past corrupted current PCM', async () => {
        const directory = new MemoryDirectory();
        const previous = await write(directory, projectId, 'previous', new Map(), new Map([['take', makePcm()]]));
        const current = await write(
            directory,
            projectId,
            'current',
            new Map(),
            new Map([['take', makePcm(longPcm(-1))]])
        );
        const pcm = await directory.getDirectoryHandle('pcm');
        const currentPath = current.pcm[0]!.channels[0]!.path.slice('pcm/'.length);
        const corrupt = pcm.files.get(currentPath)!;
        corrupt[corrupt.length - 1] = (corrupt.at(-1) ?? 0) ^ 1;

        const saved = await write(
            directory,
            projectId,
            'candidate',
            new Map(),
            new Map([['take', makePcm(longPcm(1))]])
        );
        expect((await projectDirectory.read(directory, projectId)).manifest.generation).toBe(saved.generation);
        directory.files.set('manifest.json', new TextEncoder().encode('invalid current manifest'));
        expect((await projectDirectory.read(directory, projectId)).manifest.generation).toBe(previous.generation);
    });

    it.each([
        ['quota blocked', 'failCloseName', 'Quota'],
        ['written incorrectly', 'corruptCloseName', 'failed verification'],
    ] as const)('retains the previous generation when a new original is %s', async (_, fault, message) => {
        const directory = new MemoryDirectory();
        const first = await write(directory, projectId, 'first');
        const raw = new TextEncoder().encode('second original');
        const assetHash = await hash(raw);
        const media = new Map([[assetHash, new Blob([raw])]]);
        const mediaDirectory = await directory.getDirectoryHandle('media');
        const name = `asset.${assetHash.slice(7)}.bin`;
        mediaDirectory[fault] = name;
        await expect(write(directory, projectId, 'second', media)).rejects.toThrow(message);
        const cold = await projectDirectory.read(directory, projectId);
        expect(cold.manifest.generation).toBe(first.generation);
        expect(new TextDecoder().decode(cold.document)).toBe('first');
    });

    it('preserves the previous valid original generation after same-size current corruption', async () => {
        const directory = new MemoryDirectory();
        const firstBytes = Uint8Array.from({ length: WINDOW_BYTES * 2 + 13 }, (_, index) => index % 251);
        const secondBytes = Uint8Array.from(firstBytes, (value) => value ^ 0x55);
        const firstHash = await hash(firstBytes);
        const secondHash = await hash(secondBytes);
        const first = await write(directory, projectId, 'first', new Map([[firstHash, new Blob([firstBytes])]]));
        await write(directory, projectId, 'second', new Map([[secondHash, new Blob([secondBytes])]]));
        const media = directory.directories.get('media')!;
        const name = `asset.${secondHash.slice(7)}.bin`;
        const corrupt = Uint8Array.from(media.files.get(name)!);
        corrupt[corrupt.length - 1] = (corrupt.at(-1) ?? 0) ^ 1;
        media.files.set(name, corrupt);
        await write(directory, projectId, 'third');
        directory.files.set('manifest.json', new TextEncoder().encode('broken'));
        const restored = await projectDirectory.read(directory, projectId);
        expect(restored.manifest.generation).toBe(first.generation);
        expect(restored.media.get(firstHash)).toEqual(firstBytes);
    });

    it('preserves nonempty content created between original lookup and creation', async () => {
        const directory = new MemoryDirectory();
        const previous = await write(directory, projectId, 'previous');
        const raw = Uint8Array.from({ length: WINDOW_BYTES + 3 }, (_, index) => index % 251);
        const assetHash = await hash(raw);
        const name = `asset.${assetHash.slice(7)}.bin`;
        const foreign = new Uint8Array([7, 11, 13]);
        const media = directory.directories.get('media')!;
        const getFileHandle = media.getFileHandle.bind(media);
        media.getFileHandle = async (requested, options) => {
            if (requested === name && options?.create) {
                media.files.set(name, foreign);
            }
            return getFileHandle(requested, options);
        };
        await expect(write(directory, projectId, 'next', new Map([[assetHash, new Blob([raw])]]))).rejects.toThrow(
            `Existing project content differs: ${name}`
        );
        expect(media.files.get(name)).toBe(foreign);
        expect(media.files.get(name)).toEqual(new Uint8Array([7, 11, 13]));
        expect(media.closed).not.toContain(name);
        expect((await projectDirectory.read(directory, projectId)).manifest.generation).toBe(previous.generation);
    });

    it('refuses an existing empty original without changing or removing it', async () => {
        const directory = new MemoryDirectory();
        const first = await write(directory, projectId, 'first');
        const raw = Uint8Array.from({ length: WINDOW_BYTES + 3 }, (_, index) => index % 251);
        const assetHash = await hash(raw);
        const media = directory.directories.get('media')!;
        const name = `asset.${assetHash.slice(7)}.bin`;
        const empty = new Uint8Array();
        media.files.set(name, empty);
        await expect(write(directory, projectId, 'second', new Map([[assetHash, new Blob([raw])]]))).rejects.toThrow();
        expect(media.files.get(name)).toBe(empty);
        expect((await projectDirectory.read(directory, projectId)).manifest.generation).toBe(first.generation);
    });

    it('refuses a changed source even when matching stored content already exists', async () => {
        const directory = new MemoryDirectory();
        const raw = Uint8Array.from({ length: WINDOW_BYTES + 3 }, (_, index) => index % 251);
        const assetHash = await hash(raw);
        await write(directory, projectId, 'first', new Map([[assetHash, new Blob([raw])]]));
        const changed = Uint8Array.from(raw);
        changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
        await expect(
            write(directory, projectId, 'second', new Map([[assetHash, new Blob([changed])]]))
        ).rejects.toThrow('does not match its asset hash');
    });

    it('rejects a missing or changed original even when the document and PCM are present', async () => {
        const directory = new MemoryDirectory();
        const raw = new TextEncoder().encode('original compressed media');
        const assetHash = await hash(raw);
        await write(
            directory,
            projectId,
            'first',
            new Map([[assetHash, new Blob([raw])]]),
            new Map([['buffer-1', makePcm()]])
        );
        expect((await projectDirectory.read(directory, projectId)).pcm.has('buffer-1')).toBe(true);
        const mediaDirectory = directory.directories.get('media');
        const name = `asset.${assetHash.slice(7)}.bin`;
        mediaDirectory?.files.set(name, new TextEncoder().encode('wrong'));
        await expect(projectDirectory.read(directory, projectId)).rejects.toThrow('No valid project manifest');
    });
});

describe('project directory reopen originals', () => {
    const projectId = '00000000-0000-4000-8000-000000000001';

    it('reads each original in sequential bounded windows and restores exact bytes', async () => {
        const directory = new MemoryDirectory();
        const first = Uint8Array.from(
            { length: WINDOW_BYTES * 2 + 13 },
            (_, index) => (index * 31 + (index >>> 8)) % 251
        );
        const second = Uint8Array.from({ length: WINDOW_BYTES + 7 }, (_, index) => (index * 17 + (index >>> 9)) % 253);
        const firstHash = await hash(first);
        const secondHash = await hash(second);
        await write(
            directory,
            projectId,
            'saved',
            new Map([
                [firstHash, new Blob([first])],
                [secondHash, new Blob([second])],
            ])
        );
        const media = await directory.getDirectoryHandle('media');
        const ranges: [string, number, number][] = [];
        let inFlight = 0;
        let peak = 0;
        media.backingRead = async (name, start, end) => {
            ranges.push([name, start, end]);
            inFlight++;
            peak = Math.max(peak, inFlight);
            await Promise.resolve();
            inFlight--;
        };
        const reopened = await projectDirectory.readForReopen(directory, projectId, () => true, createPcm);
        expect(reopened.media.get(firstHash)).toEqual(first);
        expect(reopened.media.get(secondHash)).toEqual(second);
        expect(peak).toBe(1);
        expect(ranges).toEqual([
            [`asset.${firstHash.slice(7)}.bin`, 0, WINDOW_BYTES],
            [`asset.${firstHash.slice(7)}.bin`, WINDOW_BYTES, WINDOW_BYTES * 2],
            [`asset.${firstHash.slice(7)}.bin`, WINDOW_BYTES * 2, first.length],
            [`asset.${secondHash.slice(7)}.bin`, 0, WINDOW_BYTES],
            [`asset.${secondHash.slice(7)}.bin`, WINDOW_BYTES, second.length],
        ]);
    });
    it.each(['tail corruption', 'truncated file', 'short window'] as const)(
        'falls back to the previous original after %s',
        async (failure) => {
            const directory = new MemoryDirectory();
            const previousBytes = Uint8Array.from({ length: WINDOW_BYTES + 9 }, (_, index) => (index * 13) % 251);
            const currentBytes = Uint8Array.from({ length: WINDOW_BYTES * 2 + 13 }, (_, index) => (index * 29) % 253);
            const previousHash = await hash(previousBytes);
            const currentHash = await hash(currentBytes);
            const previous = await write(
                directory,
                projectId,
                'previous',
                new Map([[previousHash, new Blob([previousBytes])]])
            );
            await write(directory, projectId, 'current', new Map([[currentHash, new Blob([currentBytes])]]));
            const media = await directory.getDirectoryHandle('media');
            const name = `asset.${currentHash.slice(7)}.bin`;
            const bytes = media.files.get(name)!;
            if (failure === 'tail corruption') {
                bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
            } else if (failure === 'truncated file') {
                media.files.set(name, bytes.subarray(0, -1));
            }
            const ranges: [number, number][] = [];
            media.backingRead = async (file, start, end) => {
                if (file === name) {
                    ranges.push([start, end]);
                    if (failure === 'short window' && start === WINDOW_BYTES * 2) {
                        return end - 1;
                    }
                }
                return end;
            };
            const reopened = await projectDirectory.readForReopen(directory, projectId, () => true, createPcm);
            expect(reopened.manifest.generation).toBe(previous.generation);
            expect([...reopened.media.keys()]).toEqual([previousHash]);
            expect(reopened.media.get(previousHash)).toEqual(previousBytes);
            let expectedRanges: [number, number][] = [];
            if (failure !== 'truncated file') {
                expectedRanges = [
                    [0, WINDOW_BYTES],
                    [WINDOW_BYTES, WINDOW_BYTES * 2],
                    [WINDOW_BYTES * 2, currentBytes.length],
                ];
            }
            expect(ranges).toEqual(expectedRanges);
        }
    );

    it('lets a successor finish while a superseded original read remains pending', async () => {
        const directory = new MemoryDirectory();
        const bytes = Uint8Array.from({ length: WINDOW_BYTES + 13 }, (_, index) => (index * 31) % 251);
        const assetHash = await hash(bytes);
        await write(directory, projectId, 'saved', new Map([[assetHash, new Blob([bytes])]]));
        const media = await directory.getDirectoryHandle('media');
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const ranges: [number, number][] = [];
        let active = 0;
        let peak = 0;
        media.backingRead = async (_name, start, end) => {
            ranges.push([start, end]);
            active++;
            peak = Math.max(peak, active);
            if (ranges.length === 1) {
                started.resolve();
                await release.promise;
            }
            active--;
        };
        let current = true;
        const old = projectDirectory
            .readForReopen(directory, projectId, () => current, createPcm)
            .then(
                () => undefined,
                (error: unknown) => error
            );
        await started.promise;
        current = false;
        try {
            const successor = await projectDirectory.readForReopen(directory, projectId, () => true, createPcm);
            expect(successor.media.get(assetHash)).toEqual(bytes);
            expect(peak).toBe(2);
        } finally {
            release.resolve();
        }
        expect(await old).toMatchObject({ message: 'Project directory read was superseded' });
        expect(ranges).toEqual([
            [0, WINDOW_BYTES],
            [0, WINDOW_BYTES],
            [WINDOW_BYTES, bytes.length],
        ]);
    });

    it('stops a superseded open after its pending original read settles', async () => {
        const directory = new MemoryDirectory();
        const bytes = Uint8Array.from({ length: WINDOW_BYTES * 2 + 13 }, (_, index) => (index * 31) % 251);
        const assetHash = await hash(bytes);
        await write(directory, projectId, 'saved', new Map([[assetHash, new Blob([bytes])]]));
        const media = await directory.getDirectoryHandle('media');
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const ranges: [number, number][] = [];
        media.backingRead = async (_name, start, end) => {
            ranges.push([start, end]);
            started.resolve();
            await release.promise;
        };
        let current = true;
        const outcome = projectDirectory
            .readForReopen(directory, projectId, () => current, createPcm)
            .then(
                () => undefined,
                (error: unknown) => error
            );
        await started.promise;
        current = false;
        release.resolve();
        expect(await outcome).toMatchObject({ message: 'Project directory read was superseded' });
        expect(ranges).toEqual([[0, WINDOW_BYTES]]);
    });
});

describe('project directory reopen PCM', () => {
    const projectId = '00000000-0000-4000-8000-000000000001';

    it.each(['same-size byte change', 'short file', 'short window', 'unreadable snapshot'] as const)(
        'discards the attempted generation and reopens the previous one after a %s',
        async (failure) => {
            const directory = new MemoryDirectory();
            const previousSamples = longPcm(1);
            const first = await write(
                directory,
                projectId,
                'previous',
                new Map(),
                new Map([['take', makePcm(previousSamples)]])
            );
            const currentSamples = longPcm(-1);
            const second = await write(
                directory,
                projectId,
                'attempt',
                new Map(),
                new Map([
                    ['attempt-only', makePcm()],
                    ['take', makePcm(currentSamples)],
                ])
            );
            const channel = second.pcm.find((entry) => entry.bufferId === 'take')!.channels[0]!;
            const name = channel.path.slice('pcm/'.length);
            const pcm = await directory.getDirectoryHandle('pcm');
            const bytes = pcm.files.get(name)!;
            const allReads: [number, number][] = [];
            pcm.backingRead = async (file, start, end) => {
                if (file !== name) {
                    return end;
                }
                allReads.push([start, end]);
                if (start !== WINDOW_BYTES * 2) {
                    return end;
                }
                if (failure === 'unreadable snapshot') {
                    throw new DOMException('Backing changed', 'NotReadableError');
                }
                return failure === 'short window' ? end - 4 : end;
            };
            if (failure === 'short file') {
                pcm.files.set(name, bytes.subarray(0, -4));
            } else if (failure === 'same-size byte change') {
                const last = bytes.at(-1);
                if (last === undefined) {
                    throw new Error('Expected a PCM byte to corrupt');
                }
                bytes[bytes.length - 1] = last ^ 1;
            }
            const reopened = await projectDirectory.readForReopen(directory, projectId, () => true, createPcm);
            expect(reopened.manifest.generation).toBe(first.generation);
            expect([...reopened.pcm.decoded.keys()]).toEqual(['take']);
            const samples = reopened.pcm.decoded.get('take')!.getChannelData(0);
            expect(await hash(new Uint8Array(samples.buffer))).toBe(first.pcm[0]!.channels[0]!.sha256);
            const durableBytes = new Uint8Array(previousSamples.byteLength);
            const partLengths: number[] = [];
            let offset = 0;
            await reopened.pcm.durabilitySources.get('take')!.readChannel(
                0,
                () => true,
                async (part) => {
                    partLengths.push(part.byteLength);
                    durableBytes.set(part, offset);
                    offset += part.byteLength;
                }
            );
            expect(partLengths).toEqual([WINDOW_BYTES, WINDOW_BYTES, previousSamples.byteLength - WINDOW_BYTES * 2]);
            expect(offset).toBe(previousSamples.byteLength);
            expect(durableBytes).toEqual(new Uint8Array(previousSamples.buffer));
            expect(await hash(durableBytes)).toBe(first.pcm[0]!.channels[0]!.sha256);
            const expectedReads: [number, number][] = [];
            if (failure !== 'short file') {
                expectedReads.push(
                    [0, WINDOW_BYTES],
                    [WINDOW_BYTES, WINDOW_BYTES * 2],
                    [WINDOW_BYTES * 2, channel.byteLength]
                );
            }
            expect(allReads).toEqual(expectedReads);
        }
    );

    it('falls back after corrupt inactive PCM without allocating its full buffer', async () => {
        const directory = new MemoryDirectory();
        const previousSamples = longPcm(1);
        const currentSamples = longPcm(-1);
        const previous = await write(
            directory,
            projectId,
            'previous',
            new Map(),
            new Map([['take', makePcm(previousSamples)]])
        );
        const current = await write(
            directory,
            projectId,
            'current',
            new Map(),
            new Map([['take', makePcm(currentSamples)]])
        );
        const channel = current.pcm[0]!.channels[0]!;
        const pcm = await directory.getDirectoryHandle('pcm');
        const bytes = pcm.files.get(channel.path.slice('pcm/'.length));
        if (!bytes) {
            throw new Error('Expected current PCM');
        }
        bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
        const allocate = vi.fn(createPcm);
        const reopened = await projectDirectory.readForReopen(directory, projectId, () => true, {
            createBuffer: allocate,
            selectDeferred: () => new Set(['take']),
        });
        expect(reopened.manifest.generation).toBe(previous.generation);
        expect(reopened.pcm.decoded.size).toBe(0);
        expect(allocate.mock.calls.every(([, length]) => length === 1)).toBe(true);
        const chunks: Uint8Array[] = [];
        await reopened.pcm.durabilitySources.get('take')!.readChannel(
            0,
            () => true,
            async (part) => {
                chunks.push(part);
            }
        );
        const joined = new Uint8Array(previousSamples.byteLength);
        let offset = 0;
        for (const part of chunks) {
            joined.set(part, offset);
            offset += part.byteLength;
        }
        expect(await hash(joined)).toBe(previous.pcm[0]!.channels[0]!.sha256);
        const selectedSnapshots: string[] = [];
        const decodedPrevious = await projectDirectory.readForReopen(directory, projectId, () => true, {
            createBuffer: createPcm,
            selectDeferred: (snapshot) => {
                selectedSnapshots.push(snapshot);
                if (snapshot === JSON.stringify({ name: 'current' })) {
                    return new Set(['take']);
                }
                return new Set();
            },
        });
        expect(selectedSnapshots).toEqual([JSON.stringify({ name: 'current' }), JSON.stringify({ name: 'previous' })]);
        expect(decodedPrevious.manifest.generation).toBe(previous.generation);
        const restored = decodedPrevious.pcm.decoded.get('take');
        if (!restored) {
            throw new Error('Expected previous-generation PCM to be decoded');
        }
        expect(await hash(new Uint8Array(restored.getChannelData(0).buffer))).toBe(
            previous.pcm[0]!.channels[0]!.sha256
        );
    });

    it('falls back when otherwise valid channel entries describe unequal frame counts', async () => {
        const directory = new MemoryDirectory();
        const previous = await write(directory, projectId, 'previous', new Map(), new Map([['take', makePcm()]]));
        const left = longPcm(1);
        const right = longPcm(-1);
        const current = await write(
            directory,
            projectId,
            'current',
            new Map(),
            new Map([['take', makePcm(left, [left, right])]])
        );
        const mismatched = {
            ...current,
            pcm: [{ ...current.pcm[0], channels: [current.pcm[0]!.channels[0], previous.pcm[0]!.channels[0]] }],
        };
        directory.files.set('manifest.json', new TextEncoder().encode(JSON.stringify(mismatched)));

        const reopened = await projectDirectory.readForReopen(directory, projectId, () => true, createPcm);
        expect(reopened.manifest.generation).toBe(previous.generation);
        expect(reopened.pcm.decoded.get('take')?.numberOfChannels).toBe(1);
    });

    it('abandons a deferred PCM read when its project is superseded', async () => {
        const directory = new MemoryDirectory();
        const samples = longPcm(1);
        await write(directory, projectId, 'saved', new Map(), new Map([['take', makePcm(samples)]]));
        const pcm = await directory.getDirectoryHandle('pcm');
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const ranges: [number, number][] = [];
        pcm.backingRead = async (_name, start, end) => {
            ranges.push([start, end]);
            started.resolve();
            await release.promise;
        };
        let current = true;
        const allocate = vi.fn(createPcm);
        const outcome = projectDirectory
            .readForReopen(directory, projectId, () => current, {
                createBuffer: allocate,
                selectDeferred: () => new Set(['take']),
            })
            .then(
                () => undefined,
                (error: unknown) => error
            );
        await started.promise;
        current = false;
        release.resolve();
        expect(await outcome).toMatchObject({ message: 'Project directory read was superseded' });
        expect(ranges).toEqual([[0, WINDOW_BYTES]]);
        expect(allocate).not.toHaveBeenCalled();
    });

    it('keeps the original snapshot after a path changes between windows', async () => {
        const directory = new MemoryDirectory();
        const samples = longPcm(1);
        const manifest = await write(directory, projectId, 'saved', new Map(), new Map([['take', makePcm(samples)]]));
        const channel = manifest.pcm[0]!.channels[0]!;
        const name = channel.path.slice('pcm/'.length);
        const pcm = await directory.getDirectoryHandle('pcm');
        let snapshots = 0;
        pcm.onSnapshotSize = () => snapshots++;
        pcm.backingRead = async (file, start) => {
            if (file === name && start === 0) {
                pcm.files.set(file, new Uint8Array(channel.byteLength));
            }
        };

        const reopened = await projectDirectory.readForReopen(directory, projectId, () => true, createPcm);
        const frames = reopened.pcm.decoded.get('take')!.getChannelData(0);
        expect(snapshots).toBe(1);
        expect(await hash(new Uint8Array(frames.buffer))).toBe(channel.sha256);
        await expect(
            reopened.pcm.durabilitySources.get('take')!.readChannel(
                0,
                () => true,
                async () => {}
            )
        ).rejects.toThrow('Project file failed integrity verification');
        await expect(projectDirectory.readForReopen(directory, projectId, () => true, createPcm)).rejects.toThrow(
            'No valid project manifest generation is available'
        );
    });

    it('keeps an unsettled read exclusive while a successor prepares its snapshot', async () => {
        const directory = new MemoryDirectory();
        const samples = longPcm(1);
        const manifest = await write(directory, projectId, 'saved', new Map(), new Map([['take', makePcm(samples)]]));
        const pcm = await directory.getDirectoryHandle('pcm');
        const firstRead = Promise.withResolvers<void>();
        const secondSnapshot = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const ranges: [number, number][] = [];
        let snapshots = 0;
        pcm.onSnapshotSize = () => {
            if (++snapshots === 2) {
                secondSnapshot.resolve();
            }
        };
        pcm.backingRead = async (_name, start, end) => {
            ranges.push([start, end]);
            if (ranges.length === 1) {
                firstRead.resolve();
                await release.promise;
            }
        };
        let current = true;
        let attempts = 0;
        const old = projectDirectory.readForReopen(
            directory,
            projectId,
            () => current,
            (...args) => {
                attempts++;
                return createPcm(...args);
            }
        );
        const oldOutcome = old.then(
            () => undefined,
            (error: unknown) => error
        );
        const successor = (async () => {
            try {
                await Promise.race([firstRead.promise, old]);
                const prepared = projectDirectory.readForReopen(directory, projectId, () => true, createPcm);
                await Promise.race([secondSnapshot.promise, prepared]);
                expect(ranges).toEqual([[0, WINDOW_BYTES]]);
                return prepared;
            } finally {
                current = false;
                release.resolve();
            }
        })();
        const [reopened, oldError] = await Promise.all([successor, oldOutcome]);
        expect(oldError).toBeInstanceOf(Error);
        expect(oldError).toMatchObject({ message: 'Project directory read was superseded' });
        expect(attempts).toBe(0);
        expect(ranges).toEqual([
            [0, WINDOW_BYTES],
            [0, WINDOW_BYTES],
            [WINDOW_BYTES, WINDOW_BYTES * 2],
            [WINDOW_BYTES * 2, samples.byteLength],
        ]);
        expect(reopened.manifest.generation).toBe(manifest.generation);
        expect(await hash(new Uint8Array(reopened.pcm.decoded.get('take')!.getChannelData(0).buffer))).toBe(
            manifest.pcm[0]!.channels[0]!.sha256
        );
    });

    it('verifies a legacy non-sliceable input before admitting decoded PCM', async () => {
        const directory = new MemoryDirectory();
        const manifest = await write(directory, projectId, 'saved', new Map(), new Map([['take', makePcm()]]));
        const channel = manifest.pcm[0]!.channels[0]!;
        const pcm = await directory.getDirectoryHandle('pcm');
        pcm.sliceable = false;
        const reopened = await projectDirectory.readForReopen(directory, projectId, () => true, createPcm);
        expect(reopened.pcm.decoded.get('take')?.getChannelData(0)).toEqual(new Float32Array([0.25, -0.5]));
        pcm.files.set(channel.path.slice('pcm/'.length), new Uint8Array(channel.byteLength + 4));
        await expect(projectDirectory.readForReopen(directory, projectId, () => true, createPcm)).rejects.toThrow(
            'No valid project manifest generation is available'
        );
    });

    it('throws ProjectVersionTooNewError for sourdaw-project-directory-v2 without falling back to manifest.previous.json', async () => {
        const directory = new MemoryDirectory();
        await write(directory, projectId, 'first');
        await write(directory, projectId, 'second');
        expect(directory.files.has('manifest.previous.json')).toBe(true);

        directory.files.set(
            'manifest.json',
            new TextEncoder().encode(
                JSON.stringify({
                    format: 'sourdaw-project-directory-v2',
                    projectId,
                    futureSchema: true,
                })
            )
        );

        let readError: unknown;
        try {
            await projectDirectory.read(directory, projectId);
        } catch (error) {
            readError = error;
        }
        expect(isProjectVersionTooNewError(readError)).toBe(true);

        let reopenError: unknown;
        try {
            await projectDirectory.readForReopen(directory, projectId, () => true, createPcm);
        } catch (error) {
            reopenError = error;
        }
        expect(isProjectVersionTooNewError(reopenError)).toBe(true);
    });
});

describe('project directory branches', () => {
    const projectId = '00000000-0000-4000-8000-000000000001';

    it('writes and verifies branches while keeping generations without branches readable', async () => {
        const directory = new MemoryDirectory();
        const withoutBranches = await write(directory, projectId, 'without-branches');
        expect('branches' in withoutBranches).toBe(false);
        const readWithoutBranches = await projectDirectory.read(directory, projectId);
        expect('branches' in readWithoutBranches).toBe(false);
        expect(readWithoutBranches.branches).toBeUndefined();

        const serializedBranches = JSON.stringify({
            activeBranchId: 'dub',
            branches: [
                {
                    branchId: 'main',
                    name: 'Main',
                    rootDocId: 'branch_main',
                    sourceBranchId: null,
                    createdAt: 1,
                    createdFromHeads: [],
                    note: '',
                },
                {
                    branchId: 'dub',
                    name: 'Dub',
                    rootDocId: 'branch_dub',
                    sourceBranchId: 'main',
                    createdAt: 2,
                    createdFromHeads: [],
                    note: '',
                },
            ],
        });
        const withBranches = await projectDirectory.write({
            directory,
            projectId,
            document: new TextEncoder().encode('with-branches'),
            snapshot: JSON.stringify({ name: 'with-branches' }),
            branches: serializedBranches,
            media: new Map(),
            unavailableOriginals: [],
            pcm: new Map(),
            isCurrent: () => true,
        });
        expect(withBranches.branches?.path).toMatch(/^branches\.[a-f0-9]{64}\.json$/);
        expect(directory.files.has(withBranches.branches!.path)).toBe(true);

        const readWithBranches = await projectDirectory.read(directory, projectId);
        expect(readWithBranches.branches).toBe(serializedBranches);
        expect(readWithBranches.manifest.branches).toEqual(withBranches.branches);
    });

    it('falls back to manifest.previous.json when branches content is tampered or manifest.branches is invalid', async () => {
        const directory = new MemoryDirectory();
        const previous = await projectDirectory.write({
            directory,
            projectId,
            document: new TextEncoder().encode('previous'),
            snapshot: JSON.stringify({ name: 'previous' }),
            branches: JSON.stringify({ activeBranchId: 'main', branches: [] }),
            media: new Map(),
            unavailableOriginals: [],
            pcm: new Map(),
            isCurrent: () => true,
        });
        const currentBranches = JSON.stringify({ activeBranchId: 'dub', branches: [] });
        const current = await projectDirectory.write({
            directory,
            projectId,
            document: new TextEncoder().encode('current'),
            snapshot: JSON.stringify({ name: 'current' }),
            branches: currentBranches,
            media: new Map(),
            unavailableOriginals: [],
            pcm: new Map(),
            isCurrent: () => true,
        });

        const branchesFile = directory.files.get(current.branches!.path)!;
        branchesFile[0] = (branchesFile[0] ?? 0) ^ 1;
        const afterCorruptBytes = await projectDirectory.read(directory, projectId);
        expect(afterCorruptBytes.manifest.generation).toBe(previous.generation);
        expect(afterCorruptBytes.branches).toBe(JSON.stringify({ activeBranchId: 'main', branches: [] }));

        directory.files.set(
            'manifest.json',
            new TextEncoder().encode(
                JSON.stringify({
                    ...current,
                    branches: { ...current.branches!, path: 'wrong-prefix.json' },
                })
            )
        );
        const afterInvalidManifestEntry = await projectDirectory.read(directory, projectId);
        expect(afterInvalidManifestEntry.manifest.generation).toBe(previous.generation);
    });
});
