import { open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { hashBytesSha256 } from '#/infra/archive/contentHash';
import { createCrc32 } from '#/infra/archive/crc32';
import { createStreamingStoreZipWriter } from '#/infra/archive/createStreamingStoreZipWriter';
import {
    MAX_ENTRIES,
    MAX_ENTRY_UNCOMPRESSED_BYTES,
    MAX_GUARDED_ZIP_BYTES,
} from '#/infra/archive/randomAccessZipValidation';
import { readRandomAccessZip, type RandomAccessZipSource } from '#/infra/archive/readRandomAccessZip';

import { MAX_SNAPSHOT_BYTES } from '../../../models/PortableProjectBundle';
import { deriveDeterministicProjectId, type ProjectData } from '../../../models/ProjectData';
import { readPortableProjectBundle } from '../portableProjectBundleReader';
import { writePortableProjectBundle, type PortableAudioExportSource } from '../portableProjectBundleWriter';

function createMinimalSnapshot(projectId: string, bufferIds: readonly string[]): ProjectData {
    return {
        version: 2,
        meta: {
            projectId,
            name: 'Large Stems',
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        transport: {
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            loopStart: 0,
            loopEnd: 16,
            isLooping: false,
            metronomeEnabled: false,
            metronomeVolume: 0.5,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 0,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 1,
            masterGain: 1,
        },
        arrangement: {
            tracks: bufferIds.map((bufferId, index) => ({
                id: `track-${String(index)}`,
                name: `Stem ${String(index)}`,
                kind: 'audio' as const,
                muted: false,
                soloed: false,
                armed: false,
                gain: 1,
                pan: 0,
                color: '#fff',
                clips: [
                    {
                        id: `clip-${String(index)}`,
                        trackId: `track-${String(index)}`,
                        name: `Clip ${String(index)}`,
                        startBeat: 0,
                        endBeat: 4,
                        type: 'audio' as const,
                        bufferId,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '#fff',
                        locked: false,
                        muted: false,
                    },
                ],
                devices: [],
                sends: [],
                midiFx: [],
                frozen: false,
                freezeState: { status: 'unfrozen' as const },
                parentId: null,
                collapsed: false,
                inputMonitoring: 'auto' as const,
                hidden: false,
                disabled: false,
                height: 80,
                outputId: 'master',
                automationMode: 'read' as const,
                groupId: null,
                soloSafe: false,
                notes: '',
                inputId: null,
                activeAlternativeId: `alt-${String(index)}`,
                alternatives: [{ id: `alt-${String(index)}`, name: 'Alternative 1', clips: [] }],
                vcaGroupId: null,
                midiOutputTrackId: null,
                followChordTrack: false,
            })),
        },
        automation: { lanes: [] },
        mixer: { master: { gain: 1, pan: 0 }, buses: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        markers: [],
        history: { checkpoints: [] },
    };
}

function deterministicSample(stemIndex: number, channel: number, frame: number): number {
    // Fast deterministic float32 pattern that differs per stem, channel, and frame
    const mixed = ((stemIndex + 1) * 73856093 + (channel + 1) * 19349663 + frame * 83492791) & 0x7fff;
    return (mixed - 16384) / 16384;
}

function createProceduralStemSource(stemIndex: number, length: number, sampleRate: number): PortableAudioExportSource {
    return {
        sampleRate,
        numberOfChannels: 2,
        length,
        readChannelSlice(channel: number, startFrame: number, frameCount: number): Float32Array {
            const out = new Float32Array(frameCount);
            for (let i = 0; i < frameCount; i += 1) {
                out[i] = deterministicSample(stemIndex, channel, startFrame + i);
            }
            return out;
        },
    };
}

async function openFileZipSource(
    filePath: string
): Promise<{ source: RandomAccessZipSource; close: () => Promise<void> }> {
    const info = await stat(filePath);
    const handle = await open(filePath, 'r');
    return {
        source: {
            size: info.size,
            async slice(start: number, end: number): Promise<Uint8Array<ArrayBuffer>> {
                const length = end - start;
                const buffer = new Uint8Array(new ArrayBuffer(length));
                const { bytesRead } = await handle.read(buffer, 0, length, start);
                if (bytesRead !== length) {
                    throw new Error(`Short read: expected ${String(length)}, got ${String(bytesRead)}`);
                }
                return buffer;
            },
        },
        close: () => handle.close(),
    };
}

function createMemoryAudioBuffer(numberOfChannels: number, length: number, sampleRate: number): AudioBuffer {
    const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    return {
        sampleRate,
        numberOfChannels,
        length,
        duration: length / sampleRate,
        getChannelData: (ch: number) => channels[ch]!,
        copyFromChannel: (dest: Float32Array<ArrayBuffer>, ch: number, offset = 0) => {
            dest.set(channels[ch]!.subarray(offset, offset + dest.length));
        },
        copyToChannel: (src: Float32Array<ArrayBuffer>, ch: number, offset = 0) => {
            channels[ch]!.set(src, offset);
        },
    };
}

describe('portableProjectBundle large round-trip and safety', () => {
    it('streams 8 distinct 3-minute stereo 48 kHz stems (>552 MiB PCM) to disk and verifies bit-for-bit with bounded heap', async () => {
        const tempPath = join(tmpdir(), `sourdaw-3778-stems-${crypto.randomUUID()}.sourdaw`);
        const STEMS = 8;
        const LENGTH = 180 * 48_000;
        const SAMPLE_RATE = 48_000;
        const projectId = deriveDeterministicProjectId('large-stems');
        const bufferIds = Array.from({ length: STEMS }, (_, i) => `stem-${String(i)}`);
        const audioBuffers: Record<string, PortableAudioExportSource> = {};
        for (let i = 0; i < STEMS; i += 1) {
            audioBuffers[bufferIds[i]!] = createProceduralStemSource(i, LENGTH, SAMPLE_RATE);
        }

        const handle = await open(tempPath, 'w');
        let handleClosed = false;
        try {
            const startMemory = process.memoryUsage();
            const manifest = await writePortableProjectBundle({
                projectId,
                snapshot: createMinimalSnapshot(projectId, bufferIds),
                audioBuffers,
                missingBufferIds: [],
                originalMedia: new Map(),
                unavailableOriginals: [],
                rootDocumentBytes: new Uint8Array([0x85, 0x6f, 0x4a, 0x83, 1, 2, 3, 4]),
                sink: async (chunk) => {
                    expect(chunk.byteLength).toBeLessThanOrEqual(512 * 1024);
                    await handle.write(chunk);
                },
            });
            await handle.close();
            handleClosed = true;

            const info = await stat(tempPath);
            expect(info.size).toBeGreaterThan(552_960_000);
            expect(new Set(manifest.assets.map((asset) => asset.contentHash)).size).toBe(STEMS);
            expect(manifest.assets.every((asset) => asset.mode === 'embed')).toBe(true);

            const opened = await openFileZipSource(tempPath);
            let verifiedAssets = 0;
            let mismatchCount = 0;
            try {
                const loaded = await readPortableProjectBundle(opened.source, {
                    createAudioBuffer: (channels, length, sampleRate) => {
                        expect(channels).toBe(2);
                        expect(length).toBe(LENGTH);
                        expect(sampleRate).toBe(SAMPLE_RATE);
                        const asset = manifest.assets[verifiedAssets];
                        verifiedAssets += 1;
                        const stemId = asset?.bufferIds[0] ?? '';
                        const stemIndex = Number.parseInt(stemId.replace('stem-', ''), 10);
                        expect(Number.isInteger(stemIndex)).toBe(true);
                        return {
                            sampleRate,
                            numberOfChannels: channels,
                            length,
                            duration: length / sampleRate,
                            getChannelData: () => new Float32Array(0),
                            copyFromChannel: () => undefined,
                            copyToChannel(source: Float32Array<ArrayBuffer>, channelNumber: number, offset = 0): void {
                                for (let i = 0; i < source.length; i += 1) {
                                    if (source[i] !== deterministicSample(stemIndex, channelNumber, offset + i)) {
                                        mismatchCount += 1;
                                    }
                                }
                            },
                        };
                    },
                    validateSnapshot: (raw, id) => {
                        const parsed = raw as ProjectData;
                        expect(parsed.meta.projectId).toBe(id);
                        return {
                            data: parsed,
                            expectedBufferIds: bufferIds,
                            expectedOriginalHashes: [],
                        };
                    },
                });
                expect(loaded.entryOrder.at(-1)).toBe('manifest.json');
                expect(loaded.rootDocumentBytes).toEqual(new Uint8Array([0x85, 0x6f, 0x4a, 0x83, 1, 2, 3, 4]));
                expect(verifiedAssets).toBe(STEMS);
                expect(mismatchCount).toBe(0);
            } finally {
                await opened.close();
            }

            const endMemory = process.memoryUsage();
            expect(endMemory.heapUsed - startMemory.heapUsed).toBeLessThan(64 * 1024 * 1024);
            expect(endMemory.arrayBuffers - startMemory.arrayBuffers).toBeLessThan(64 * 1024 * 1024);
        } finally {
            if (!handleClosed) {
                await handle.close();
            }
            await rm(tempPath, { force: true });
        }
    }, 120_000);

    it('deduplicates identical audio buffers and handles reference mode, corruption, coverage mismatch, and abort', async () => {
        const projectId = deriveDeterministicProjectId('bundle-edge-cases');
        const samples = new Float32Array([0.1, -0.2, 0.3, -0.4]);
        const sharedSource: PortableAudioExportSource = {
            sampleRate: 48_000,
            numberOfChannels: 1,
            length: samples.length,
            readChannelSlice: (_ch, start, count) => samples.subarray(start, start + count),
        };
        const originalBytes = new Uint8Array([10, 20, 30, 40]);
        const originalHash = hashBytesSha256(originalBytes);
        const snapshot = createMinimalSnapshot(projectId, ['buf-a', 'buf-b']);
        snapshot.arrangement.tracks[0]!.clips[0]!.assetHash = originalHash;

        const chunks: Uint8Array<ArrayBuffer>[] = [];
        const manifest = await writePortableProjectBundle({
            projectId,
            snapshot,
            audioBuffers: {
                'buf-a': { ...sharedSource, freezeProjectId: 12 },
                'buf-b': sharedSource,
            },
            missingBufferIds: [],
            originalMedia: new Map([[originalHash, new Blob([originalBytes])]]),
            unavailableOriginals: [],
            rootDocumentBytes: new Uint8Array([9, 8, 7]),
            sink: (chunk) => {
                chunks.push(chunk);
            },
        });

        expect(manifest.assets).toHaveLength(1);
        expect(manifest.assets[0]?.bufferIds).toEqual(['buf-a', 'buf-b']);
        expect(manifest.assets[0]?.freezeProjectIds).toEqual({ 'buf-a': 12 });

        const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
        const archive = new Uint8Array(new ArrayBuffer(total));
        let off = 0;
        for (const chunk of chunks) {
            archive.set(chunk, off);
            off += chunk.byteLength;
        }
        const source: RandomAccessZipSource = {
            size: archive.byteLength,
            slice: async (start, end) => archive.slice(start, end),
        };

        const loaded = await readPortableProjectBundle(source, {
            createAudioBuffer: createMemoryAudioBuffer,
            validateSnapshot: (raw, id) => {
                const parsed = raw as ProjectData;
                expect(parsed.meta.projectId).toBe(id);
                return {
                    data: parsed,
                    expectedBufferIds: ['buf-a', 'buf-b'],
                    expectedOriginalHashes: [originalHash],
                };
            },
        });
        expect(loaded.entryOrder.at(-1)).toBe('manifest.json');
        expect(loaded.decodedAudioBuffers['buf-a']).toBe(loaded.decodedAudioBuffers['buf-b']);
        expect(loaded.decodedFreezeProjectIds).toEqual({ 'buf-a': 12 });
        expect(Object.keys(loaded.decodedDurabilitySources)).toEqual(['buf-b']);
        expect(loaded.originalMedia.get(originalHash)).toEqual(originalBytes);

        // Coverage mismatch rejection
        await expect(
            readPortableProjectBundle(source, {
                createAudioBuffer: createMemoryAudioBuffer,
                validateSnapshot: (raw) => ({
                    data: raw as ProjectData,
                    expectedBufferIds: ['buf-a', 'buf-b', 'buf-missing'],
                    expectedOriginalHashes: [originalHash],
                }),
            })
        ).rejects.toThrow(/coverage/i);

        // Reference mode leaves unresolved buffers reported
        const refManifest = {
            ...manifest,
            assets: manifest.assets.map((asset) => ({ ...asset, mode: 'reference' as const })),
        };
        const refChunks: Uint8Array<ArrayBuffer>[] = [];
        const zipWriter = createStreamingStoreZipWriter({
            sink: (c) => {
                refChunks.push(c);
            },
        });
        const reader = await readRandomAccessZip(source);
        for (const path of reader.entryOrder) {
            if (path === 'manifest.json' || path.startsWith('media/')) {
                continue;
            }
            const data = await reader.readEntryBytes(path);
            const crc = createCrc32();
            crc.update(data);
            await zipWriter.beginEntry({ path, byteLength: data.byteLength, crc32: crc.digest() });
            await zipWriter.write(data);
            await zipWriter.endEntry();
        }
        const refManifestBytes = new TextEncoder().encode(JSON.stringify(refManifest));
        const refCrc = createCrc32();
        refCrc.update(refManifestBytes);
        await zipWriter.beginEntry({
            path: 'manifest.json',
            byteLength: refManifestBytes.byteLength,
            crc32: refCrc.digest(),
        });
        await zipWriter.write(refManifestBytes);
        await zipWriter.endEntry();
        await zipWriter.finish();
        const refBytes = new Uint8Array(new ArrayBuffer(refChunks.reduce((s, c) => s + c.byteLength, 0)));
        let refOff = 0;
        for (const c of refChunks) {
            refBytes.set(c, refOff);
            refOff += c.byteLength;
        }
        const refLoaded = await readPortableProjectBundle(
            { size: refBytes.byteLength, slice: async (s, e) => refBytes.slice(s, e) },
            {
                createAudioBuffer: createMemoryAudioBuffer,
                validateSnapshot: (raw) => ({
                    data: raw as ProjectData,
                    expectedBufferIds: ['buf-a', 'buf-b'],
                    expectedOriginalHashes: [originalHash],
                }),
            }
        );
        expect(refLoaded.unresolvedReferenceBufferIds).toEqual(['buf-a', 'buf-b']);
        expect(Object.keys(refLoaded.decodedAudioBuffers)).toEqual([]);

        // Mid-stream abort
        let calls = 0;
        await expect(
            writePortableProjectBundle({
                projectId,
                snapshot,
                audioBuffers: { 'buf-a': sharedSource },
                missingBufferIds: ['buf-b'],
                originalMedia: new Map(),
                unavailableOriginals: [originalHash],
                rootDocumentBytes: null,
                sink: () => undefined,
                checkContinue: () => {
                    calls += 1;
                    if (calls >= 3) {
                        throw new Error('aborted');
                    }
                },
            })
        ).rejects.toThrow(/aborted/);
    });

    it('rejects non-last manifest, extra ZIP entries, prototype bufferIds, and writer/bundle size limits', async () => {
        const projectId = deriveDeterministicProjectId('bundle-security');
        const samples = new Float32Array([0.1, -0.2, 0.3, -0.4]);
        const snapshot = createMinimalSnapshot(projectId, ['buf-a']);
        const baseChunks: Uint8Array<ArrayBuffer>[] = [];
        const manifest = await writePortableProjectBundle({
            projectId,
            snapshot,
            audioBuffers: {
                'buf-a': {
                    sampleRate: 48_000,
                    numberOfChannels: 1,
                    length: samples.length,
                    readChannelSlice: (_ch, start, count) => samples.subarray(start, start + count),
                },
            },
            missingBufferIds: [],
            originalMedia: new Map(),
            unavailableOriginals: [],
            rootDocumentBytes: null,
            sink: (chunk) => {
                baseChunks.push(chunk);
            },
        });
        const totalBase = baseChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
        const baseBytes = new Uint8Array(new ArrayBuffer(totalBase));
        let baseOffset = 0;
        for (const chunk of baseChunks) {
            baseBytes.set(chunk, baseOffset);
            baseOffset += chunk.byteLength;
        }
        const baseReader = await readRandomAccessZip({
            size: baseBytes.byteLength,
            slice: async (start, end) => baseBytes.slice(start, end),
        });

        async function rebuildZip(entries: Array<{ path: string; bytes: Uint8Array }>): Promise<RandomAccessZipSource> {
            const out: Uint8Array<ArrayBuffer>[] = [];
            const writer = createStreamingStoreZipWriter({
                sink: (chunk) => {
                    out.push(chunk);
                },
            });
            for (const entry of entries) {
                const crc = createCrc32();
                crc.update(entry.bytes);
                await writer.beginEntry({ path: entry.path, byteLength: entry.bytes.byteLength, crc32: crc.digest() });
                await writer.write(entry.bytes);
                await writer.endEntry();
            }
            await writer.finish();
            const merged = new Uint8Array(new ArrayBuffer(out.reduce((sum, chunk) => sum + chunk.byteLength, 0)));
            let offset = 0;
            for (const chunk of out) {
                merged.set(chunk, offset);
                offset += chunk.byteLength;
            }
            return { size: merged.byteLength, slice: async (start, end) => merged.slice(start, end) };
        }

        const baseEntries = await Promise.all(
            baseReader.entryOrder.map(async (path) => ({ path, bytes: await baseReader.readEntryBytes(path) }))
        );
        const manifestEntry = baseEntries.find((entry) => entry.path === 'manifest.json')!;
        const nonManifestEntries = baseEntries.filter((entry) => entry.path !== 'manifest.json');

        // 1. manifest.json not last
        const nonLastSource = await rebuildZip([manifestEntry, ...nonManifestEntries]);
        await expect(
            readPortableProjectBundle(nonLastSource, {
                createAudioBuffer: createMemoryAudioBuffer,
                validateSnapshot: (raw) => ({
                    data: raw as ProjectData,
                    expectedBufferIds: ['buf-a'],
                    expectedOriginalHashes: [],
                }),
            })
        ).rejects.toThrow(/manifest\.json as its final ZIP entry/i);

        // 2. extra unreferenced ZIP entry
        const extraSource = await rebuildZip([
            ...nonManifestEntries,
            { path: 'stray.txt', bytes: new TextEncoder().encode('unexpected') },
            manifestEntry,
        ]);
        await expect(
            readPortableProjectBundle(extraSource, {
                createAudioBuffer: createMemoryAudioBuffer,
                validateSnapshot: (raw) => ({
                    data: raw as ProjectData,
                    expectedBufferIds: ['buf-a'],
                    expectedOriginalHashes: [],
                }),
            })
        ).rejects.toThrow(/inventory disagrees/i);

        // 3. __proto__ bufferId rejected by manifest parser
        const protoManifest = {
            ...manifest,
            assets: manifest.assets.map((asset) => ({ ...asset, bufferIds: ['__proto__'] })),
        };
        const protoSource = await rebuildZip([
            ...nonManifestEntries,
            { path: 'manifest.json', bytes: new TextEncoder().encode(JSON.stringify(protoManifest)) },
        ]);
        await expect(
            readPortableProjectBundle(protoSource, {
                createAudioBuffer: createMemoryAudioBuffer,
                validateSnapshot: (raw) => ({
                    data: raw as ProjectData,
                    expectedBufferIds: ['__proto__'],
                    expectedOriginalHashes: [],
                }),
            })
        ).rejects.toThrow(/Invalid or duplicate portable manifest bufferId/i);

        // 4. Writer rejects entry > 512 MiB and archive > 2 GiB
        const limitWriter = createStreamingStoreZipWriter({ sink: () => undefined });
        await expect(
            limitWriter.beginEntry({ path: 'huge.bin', byteLength: MAX_ENTRY_UNCOMPRESSED_BYTES + 1, crc32: 0 })
        ).rejects.toThrow(/uncompressed byte limit/i);

        const archiveLimitWriter = createStreamingStoreZipWriter({ sink: () => undefined });
        const chunk512 = 512 * 1024 * 1024;
        expect(chunk512 * 4).toBe(MAX_GUARDED_ZIP_BYTES);
        await expect(
            archiveLimitWriter.beginEntry({ path: 'too-big.bin', byteLength: MAX_GUARDED_ZIP_BYTES + 1, crc32: 0 })
        ).rejects.toThrow(/uncompressed byte limit|archive limit|archive byte limit/i);

        // 5. Writer rejects > MAX_ENTRIES (10,000)
        const manyWriter = createStreamingStoreZipWriter({ sink: () => undefined });
        const oneByte = new Uint8Array([1]);
        const oneCrc = createCrc32();
        oneCrc.update(oneByte);
        const crcVal = oneCrc.digest();
        for (let i = 0; i < MAX_ENTRIES; i += 1) {
            await manyWriter.beginEntry({ path: `e/${String(i)}.bin`, byteLength: 1, crc32: crcVal });
            await manyWriter.write(oneByte);
            await manyWriter.endEntry();
        }
        await expect(manyWriter.beginEntry({ path: 'e/overflow.bin', byteLength: 1, crc32: crcVal })).rejects.toThrow(
            /entry count exceeds 10000/i
        );

        // 6. Writer rejects snapshot > MAX_SNAPSHOT_BYTES
        const bloatedSnapshot = createMinimalSnapshot(projectId, []);
        bloatedSnapshot.meta.name = 'x'.repeat(MAX_SNAPSHOT_BYTES + 1);
        await expect(
            writePortableProjectBundle({
                projectId,
                snapshot: bloatedSnapshot,
                audioBuffers: {},
                missingBufferIds: [],
                originalMedia: new Map(),
                unavailableOriginals: [],
                rootDocumentBytes: null,
                sink: () => undefined,
            })
        ).rejects.toThrow(/snapshot exceeds/i);
    });
});
