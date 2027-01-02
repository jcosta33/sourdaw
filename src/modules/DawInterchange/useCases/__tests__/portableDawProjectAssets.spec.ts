import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    decodeAudioData: vi.fn(),
    getAudioContext: vi.fn(),
    getCachedAudioBuffer: vi.fn(),
    captureCachedAudioBuffersForExport: vi.fn(),
    buildProjectData: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: mocks.getAudioContext,
    getCachedAudioBuffer: mocks.getCachedAudioBuffer,
    captureCachedAudioBuffersForExport: mocks.captureCachedAudioBuffersForExport,
}));
vi.mock('#/modules/Project/useCases', () => ({
    buildProjectData: mocks.buildProjectData,
    isNativeProjectRuntimeAvailable: () => false,
}));
vi.mock('../../repositories/extractDawProjectZipEntries', async () => {
    const { extractDawProjectZipEntriesInProcess } = await import('../../testing/extractDawProjectZipEntriesInProcess');
    return { extractDawProjectZipEntries: extractDawProjectZipEntriesInProcess };
});

import { formatContentAddressedWavPath, hashBytesSha256 } from '#/infra/archive/contentHash';
import { audioBufferToWav } from '#/modules/AudioRendering/useCases';

import { decodeDawProjectAssets } from '../decodeDawProjectAssets';
import { exportDawProject } from '../exportDawProject';
import { mapToProjectData } from '../mapToProjectData';
import { parseDawProject } from '../parseDawProject';
import { parseProjectXml } from '../parseProjectXml';
import { serializeProjectXml } from '../serializeProjectXml';

function createAudioBuffer(samples: Float32Array): AudioBuffer {
    return {
        sampleRate: 48_000,
        numberOfChannels: 1,
        length: samples.length,
        duration: samples.length / 48_000,
        getChannelData: () => samples,
        copyFromChannel: () => undefined,
        copyToChannel: () => undefined,
    } as AudioBuffer;
}

describe('DAWproject content-addressed audio and external reference mode', () => {
    it('emits external="false" for embedded clips and parses external="true" as reference mode', () => {
        const xml = serializeProjectXml({
            project: {
                version: 1,
                meta: {
                    name: 'Ref Test',
                    createdAt: 1,
                    updatedAt: 1,
                    keyRoot: 0,
                    scaleName: 'chromatic',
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
                    tracks: [
                        {
                            id: 't1',
                            name: 'Audio',
                            kind: 'audio',
                            muted: false,
                            soloed: false,
                            armed: false,
                            gain: 1,
                            pan: 0,
                            color: '#fff',
                            clips: [
                                {
                                    id: 'c1',
                                    trackId: 't1',
                                    name: 'Embedded',
                                    startBeat: 0,
                                    endBeat: 4,
                                    type: 'audio',
                                    fadeInBeats: 0,
                                    fadeOutBeats: 0,
                                    gain: 1,
                                    color: '',
                                    locked: false,
                                    muted: false,
                                    bufferId: 'b1',
                                },
                            ],
                            devices: [],
                            sends: [],
                            midiFx: [],
                            frozen: false,
                            freezeState: { status: 'unfrozen' },
                            parentId: null,
                            collapsed: false,
                            inputMonitoring: 'auto',
                            hidden: false,
                            disabled: false,
                            height: 80,
                            outputId: 'master',
                            automationMode: 'read',
                            groupId: null,
                            soloSafe: false,
                            notes: '',
                            inputId: null,
                            activeAlternativeId: 'alt-1',
                            alternatives: [{ id: 'alt-1', name: 'Alt 1', clips: [] }],
                            vcaGroupId: null,
                            midiOutputTrackId: null,
                            followChordTrack: false,
                        },
                    ],
                },
                automation: { lanes: [] },
                midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                mixer: { master: { gain: 1, pan: 0 }, buses: [] },
                markers: [],
                history: { checkpoints: [] },
            },
            audioPathByBufferId: new Map([['b1', 'audio/abc.wav']]),
        });
        expect(xml).toContain('<File path="audio/abc.wav" external="false"/>');

        const parsedEmbedded = parseProjectXml(xml);
        expect(parsedEmbedded.tracks[0]?.clips[0]?.audioAssetMode).toBe('embed');

        const refXml = xml.replace('external="false"', 'external="true"');
        const parsedRef = parseProjectXml(refXml);
        expect(parsedRef.tracks[0]?.clips[0]?.audioAssetMode).toBe('reference');

        const warnings: Parameters<typeof mapToProjectData>[0]['warnings'] = [];
        const mapped = mapToProjectData({
            parsed: {
                ...parsedRef,
                meta: { title: 'Ref Test', artist: '', comment: '' },
                audioAssets: new Map(),
            },
            bufferIdsByPath: new Map([['audio/abc.wav', 'should-not-resolve']]),
            assetHashesByPath: new Map([['audio/abc.wav', 'sha256:abc']]),
            fileName: 'ref.dawproject',
            warnings,
        });
        expect(mapped.arrangement.tracks.find((t) => t.id !== 'master')?.clips[0]?.bufferId).toBeUndefined();
        expect(warnings.some((w) => w.kind === 'missing-audio')).toBe(true);
    });

    it('deduplicates identical WAV bytes, exports evicted buffers, verifies content-addressed hashes, and propagates assetHash', async () => {
        const shared = new Float32Array([0.1, -0.2, 0.3, -0.4]);
        const expectedWavBytes = new Uint8Array(
            await audioBufferToWav(createAudioBuffer(shared), 24, undefined, { mode: 'none' })
        );
        const expectedHash = hashBytesSha256(expectedWavBytes);
        const expectedPath = formatContentAddressedWavPath('audio', expectedHash);

        mocks.buildProjectData.mockResolvedValueOnce({
            data: {
                meta: { name: 'Dedup Song' },
                transport: { tempo: 120, timeSignatureNumerator: 4, timeSignatureDenominator: 4 },
                arrangement: {
                    tracks: [
                        {
                            id: 't1',
                            name: 'Track 1',
                            kind: 'audio',
                            muted: false,
                            soloed: false,
                            gain: 1,
                            pan: 0,
                            color: '#fff',
                            devices: [],
                            sends: [],
                            clips: [
                                {
                                    id: 'c1',
                                    name: 'A',
                                    startBeat: 0,
                                    endBeat: 4,
                                    type: 'audio',
                                    bufferId: 'buf-1',
                                    fadeInBeats: 0,
                                    fadeOutBeats: 0,
                                    gain: 1,
                                },
                                {
                                    id: 'c2',
                                    name: 'B',
                                    startBeat: 4,
                                    endBeat: 8,
                                    type: 'audio',
                                    bufferId: 'buf-2',
                                    fadeInBeats: 0,
                                    fadeOutBeats: 0,
                                    gain: 1,
                                },
                                {
                                    id: 'c3',
                                    name: 'Evicted',
                                    startBeat: 8,
                                    endBeat: 12,
                                    type: 'audio',
                                    bufferId: 'buf-evicted',
                                    fadeInBeats: 0,
                                    fadeOutBeats: 0,
                                    gain: 1,
                                },
                            ],
                        },
                    ],
                },
                automation: { lanes: [] },
                midi: { notesByClipId: {} },
                markers: [],
            },
            missingBufferCount: 0,
        });
        mocks.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) =>
            bufferId === 'buf-evicted' ? null : createAudioBuffer(shared)
        );
        mocks.captureCachedAudioBuffersForExport.mockResolvedValueOnce({
            'buf-evicted': {
                sampleRate: 48_000,
                numberOfChannels: 1,
                length: shared.length,
                readChannelSlice: (_ch: number, s: number, c: number) => shared.subarray(s, s + c),
            },
        });

        const exported = await exportDawProject();
        expect(exported.missingAudioCount).toBe(0);

        const parsed = await parseDawProject(exported.bytes.slice().buffer);
        // Resident and evicted buffers with identical PCM share one deterministic 24-bit WAV entry and SHA-256 hash.
        expect(parsed.audioAssets.size).toBe(1);
        expect(parsed.audioAssets.has(expectedPath)).toBe(true);
        expect(Array.from(parsed.audioAssets.get(expectedPath) ?? [])).toEqual(Array.from(expectedWavBytes));

        const corruptedPath = formatContentAddressedWavPath('audio', hashBytesSha256(new Uint8Array([9, 9, 9])));
        mocks.getAudioContext.mockReturnValue({ decodeAudioData: mocks.decodeAudioData });
        mocks.decodeAudioData.mockResolvedValue(createAudioBuffer(shared));

        const decoded = await decodeDawProjectAssets({
            audioAssets: new Map([
                [expectedPath, expectedWavBytes],
                [corruptedPath, new Uint8Array([0, 0, 0])],
            ]),
        });
        expect(decoded.failedPaths).toEqual([corruptedPath]);
        expect(decoded.assetHashesByPath.get(expectedPath)).toBe(expectedHash);

        const mapped = mapToProjectData({
            parsed,
            bufferIdsByPath: decoded.bufferIdsByPath,
            assetHashesByPath: decoded.assetHashesByPath,
            fileName: exported.fileName,
        });
        const track = mapped.arrangement.tracks.find((t) => t.kind === 'audio');
        expect(track?.clips[0]?.assetHash).toBe(expectedHash);
        expect(track?.clips[1]?.assetHash).toBe(expectedHash);
        expect(track?.clips[2]?.assetHash).toBe(expectedHash);
    });
});
