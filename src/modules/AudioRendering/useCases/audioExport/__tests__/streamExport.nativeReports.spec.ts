// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { measureIntegratedLoudness } from '#/utils/audioMetering/measureIntegratedLoudness';

import { installStemSpoolStorage } from '../../../__tests__/installStemSpoolStorage';
import { streamExportToNative } from '../../../repositories/audioExport/streamExportToNative';
import { joinBytes } from '../../../testing/oggCodecTestWorker';
import { streamExport } from '../streamExport';

import { expectReportDescribes, reportStem, twoWavReportTargets, wavReportTargets } from './wavReportFixtures';

vi.mock('../../../repositories/audioExport/streamExportToNative', () => ({ streamExportToNative: vi.fn() }));

const openNative = vi.mocked(streamExportToNative);

type BatchEvent = 'begin' | 'write' | 'finish' | 'register';

/** A native batch that records each entry's bytes and every call, checking cancellation like the adapter. */
function recordingNativeBatch(onEvent: (event: BatchEvent, name: string) => void = () => {}) {
    const files = new Map<string, Uint8Array[]>();
    const pairs: [string, string][] = [];
    const record = { files, pairs, bytesOf: (name: string) => joinBytes(files.get(name) ?? []) };
    const batch = {
        beginFile: vi.fn(),
        registerReportPair: vi.fn(),
        commit: vi.fn(),
        abort: vi.fn(async () => {}),
    };
    openNative.mockImplementation(async ({ checkCancelled }) => {
        batch.beginFile.mockImplementation(async (name: string) => {
            onEvent('begin', name);
            checkCancelled();
            const chunks: Uint8Array[] = [];
            files.set(name, chunks);
            return {
                writer: {
                    checkCancelled,
                    async write(bytes: Uint8Array) {
                        onEvent('write', name);
                        checkCancelled();
                        chunks.push(bytes.slice());
                    },
                },
                async finish() {
                    onEvent('finish', name);
                    checkCancelled();
                },
            };
        });
        batch.registerReportPair.mockImplementation((audioName: string, reportName: string) => {
            onEvent('register', audioName);
            checkCancelled();
            pairs.push([audioName, reportName]);
        });
        batch.commit.mockImplementation(async (onCommitBegin: () => void) => {
            checkCancelled();
            onCommitBegin();
        });
        return batch;
    });
    return { batch, record };
}

beforeEach(() => vi.resetAllMocks());

const nativeStems = { kind: 'native' as const, directoryPath: '/stems' };

function writeKick(output: Awaited<ReturnType<typeof streamExport>>) {
    return output.writeAudio({
        source: reportStem(0),
        name: 'Kick',
        stemId: 'track-kick',
        onProgress: () => {},
        onLimited: () => {},
    });
}

describe('reported WAV stems on the native adapter', () => {
    it('stages each target its own report of the exact bytes written to its own WAV', async () => {
        const { batch, record } = recordingNativeBatch();
        const targets = twoWavReportTargets();
        const output = await streamExport({
            targets,
            destination: nativeStems,
            checkCancelled: () => {},
            includeWavLoudnessReports: true,
            exportMode: 'stems',
        });
        await writeKick(output);
        expect(output.reportedFiles()).toBe(0);
        await output.commit(() => {});
        expect(openNative).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ directoryPath: '/stems', requireReportPairs: true })
        );
        expect([...record.files.keys()]).toEqual([
            'Kick__a.wav',
            'Kick__a.wav.loudness.json',
            'Kick__b.wav',
            'Kick__b.wav.loudness.json',
        ]);
        expect(record.pairs).toEqual([
            ['Kick__a.wav', 'Kick__a.wav.loudness.json'],
            ['Kick__b.wav', 'Kick__b.wav.loudness.json'],
        ]);
        for (const target of targets) {
            const audioFile = `Kick__${target.id}.wav`;
            expectReportDescribes(
                record.bytesOf(`${audioFile}.loudness.json`),
                record.bytesOf(audioFile),
                audioFile,
                'track-kick',
                target
            );
        }
        expect(batch.commit).toHaveBeenCalledOnce();
        expect(output.reportedFiles()).toBe(2);
    });

    it.each([
        ['a mixdown', { exportMode: 'mixdown' as const }],
        ['an MP3 beside the WAV', { targets: wavReportTargets({ formats: ['wav', 'mp3'] }) }],
        ['a FLAC-only target', { targets: wavReportTargets({ formats: ['flac'] }) }],
        ['an unsupported rate', { targets: wavReportTargets({ sampleRate: 22050 }) }],
        ['more than two channels', { targets: wavReportTargets({ channels: 6 }) }],
    ])('refuses %s before the native adapter opens', async (_case, override) => {
        recordingNativeBatch();
        await expect(
            streamExport({
                targets: wavReportTargets(),
                destination: nativeStems,
                checkCancelled: () => {},
                includeWavLoudnessReports: true,
                exportMode: 'stems',
                ...override,
            })
        ).rejects.toThrow(/WAV loudness reports/);
        expect(openNative).not.toHaveBeenCalled();
    });

    it.each([
        ['while the WAV is staging', 'write', 'Kick.wav'],
        ['as the report opens', 'begin', 'Kick.wav.loudness.json'],
        ['while the report is staging', 'write', 'Kick.wav.loudness.json'],
        ['as the pair registers', 'register', 'Kick.wav'],
    ] as const)('aborts the batch and commits nothing when Cancel lands %s', async (_case, event, name) => {
        const controller = new AbortController();
        const { batch, record } = recordingNativeBatch((seen, entry) => {
            if (seen === event && entry === name) {
                controller.abort();
            }
        });
        const output = await streamExport({
            targets: wavReportTargets(),
            destination: nativeStems,
            checkCancelled: () => {
                if (controller.signal.aborted) {
                    throw new Error('Export cancelled');
                }
            },
            signal: controller.signal,
            includeWavLoudnessReports: true,
            exportMode: 'stems',
        });
        await expect(writeKick(output)).rejects.toThrow('Export cancelled');
        expect(controller.signal.aborted).toBe(true);
        const onCommitBegin = vi.fn();
        await expect(output.commit(onCommitBegin)).rejects.toThrow('Export cancelled');
        await output.abort();
        expect(batch.abort).toHaveBeenCalledOnce();
        expect(onCommitBegin).not.toHaveBeenCalled();
        expect(record.pairs).toEqual([]);
        expect(output.reportedFiles()).toBe(0);
    });

    it('applies one mix-derived gain to all stems in native directory export', async () => {
        const storage = installStemSpoolStorage();
        try {
            const { batch, record } = recordingNativeBatch();
            const frames = 48_000;
            const makeStem = (hz: number, amplitude: number) => {
                const pcm = [0, 1].map((channel) =>
                    Float32Array.from(
                        { length: frames },
                        (_, frame) => amplitude * Math.sin((2 * Math.PI * hz * frame) / 48_000 + channel * 0.37)
                    )
                );
                return {
                    length: frames,
                    numberOfChannels: 2,
                    sampleRate: 48_000,
                    pcm,
                    getChannelData: (c: number) => pcm[c]!,
                };
            };
            const quiet = makeStem(431, 0.02);
            const loud = makeStem(733, 0.1);
            const output = await streamExport({
                targets: wavReportTargets({
                    normalization: 'r128',
                    targetLufs: -14,
                    ceilingDbTp: -1,
                    dither: { mode: 'none' },
                }),
                destination: { kind: 'native', directoryPath: '/picked' },
                exportMode: 'stems',
                checkCancelled: () => {},
            });
            const stemSet = output.holdStems(async (source, stem) => {
                await output.writeAudio({
                    source,
                    name: stem.name,
                    stemId: stem.stemId,
                    onProgress: () => {},
                    onLimited: () => {},
                });
            });
            await stemSet.plan({ stemCount: 2, frameCount: frames, channelCount: 2 });
            await stemSet.add(quiet, { name: 'Quiet', stemId: 'quiet', index: 0, total: 2 });
            await stemSet.add(loud, { name: 'Loud', stemId: 'loud', index: 1, total: 2 });
            await stemSet.writeHeld();
            await output.commit(() => {});
            await stemSet.dispose();

            expect(openNative).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ directoryPath: '/picked' }));
            expect(batch.commit).toHaveBeenCalledOnce();

            const url = pathToFileURL(resolve('public/wasm/daw-wasm-decoder/daw_wasm_decoder.js'));
            const decoder: {
                initSync: (input: { module: Uint8Array }) => unknown;
                decode_audio_bytes: (bytes: Uint8Array) => { take_samples: () => Float32Array };
            } = await import(/* @vite-ignore */ url.href);
            decoder.initSync({ module: await readFile(new URL('daw_wasm_decoder_bg.wasm', url)) });

            const quietDecoded = decoder.decode_audio_bytes(record.bytesOf('Quiet.wav')).take_samples();
            const loudDecoded = decoder.decode_audio_bytes(record.bytesOf('Loud.wav')).take_samples();
            const gainBetween = (written: Float32Array, pcm: readonly Float32Array[]) => {
                let dot = 0;
                let energy = 0;
                for (let frame = 0; frame < frames; frame++) {
                    for (let ch = 0; ch < 2; ch++) {
                        const s = pcm[ch]![frame]!;
                        dot += written[frame * 2 + ch]! * s;
                        energy += s * s;
                    }
                }
                return dot / energy;
            };
            expect(gainBetween(quietDecoded, quiet.pcm)).toBeCloseTo(gainBetween(loudDecoded, loud.pcm), 4);
            const summed = [0, 1].map((channel) =>
                Float32Array.from(
                    { length: frames },
                    (_, frame) => quietDecoded[frame * 2 + channel]! + loudDecoded[frame * 2 + channel]!
                )
            );
            expect(measureIntegratedLoudness({ channels: summed, length: frames, sampleRate: 48_000 })).toBeCloseTo(
                -14,
                1
            );
            expect(storage.files()).toEqual([]);
        } finally {
            storage.restore();
        }
    });
});
