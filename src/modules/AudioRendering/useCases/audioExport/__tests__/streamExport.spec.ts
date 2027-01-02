// @vitest-environment node
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { measureIntegratedLoudness } from '#/utils/audioMetering/measureIntegratedLoudness';
import { measureTruePeak } from '#/utils/audioMetering/measureTruePeak';

import { installStemSpoolStorage } from '../../../__tests__/installStemSpoolStorage';
import { DELIVERY_PRESETS } from '../../../models/DeliveryPresets';
import { type WavLoudnessReport } from '../../../models/ExportLoudnessReport';
import { createDeliveryPcmSource } from '../../../repositories/audioEncoders/createDeliveryPcmSource';
import { readExportPcmBlock } from '../../../repositories/audioEncoders/readExportPcmBlock';
import {
    deferred,
    joinBytes,
    OggCodecTestWorker,
    oggPages,
    toneSource,
    useRealOggWorkerTransport,
} from '../../../testing/oggCodecTestWorker';
import { resolveDeliveryTargets } from '../../resolveDeliveryTargets';
import { streamExport } from '../streamExport';

import { expectReportDescribes, reportStem, twoWavReportTargets, wavReportTargets } from './wavReportFixtures';

afterEach(() => vi.unstubAllGlobals());

function browserOutput(holdWrite?: (bytes: Uint8Array) => Promise<void>) {
    const chunks: Uint8Array[] = [];
    const close = vi.fn(async () => {});
    const abort = vi.fn(async () => {});
    const picker = vi.fn(async () => ({
        createWritable: async () => ({
            write: async (bytes: Uint8Array) => {
                await holdWrite?.(bytes);
                chunks.push(bytes.slice());
            },
            close,
            abort,
        }),
    }));
    vi.stubGlobal('window', { showSaveFilePicker: picker });
    return { chunks, close, abort, picker };
}

function settings(formats: readonly ('wav' | 'mp3' | 'flac' | 'ogg' | 'opus')[]): Parameters<typeof streamExport>[0] {
    return {
        formats,
        destination: {
            kind: 'browser',
            suggestedName: 'mix.zip',
            extension: '.zip',
            mime: 'application/zip',
            archive: true,
        },
        bitDepth: 24,
        mp3BitRate: 128,
        dither: { mode: 'none' },
        checkCancelled: () => {},
    };
}

async function decoder() {
    const url = pathToFileURL(resolve('public/wasm/daw-wasm-decoder/daw_wasm_decoder.js'));
    const module: {
        initSync: (input: { module: Uint8Array }) => unknown;
        decode_audio_bytes: (bytes: Uint8Array) => {
            channels: number;
            sample_rate: number;
            total_frames: number;
            take_samples: () => Float32Array;
        };
    } = await import(/* @vite-ignore */ url.href);
    module.initSync({ module: await readFile(new URL('daw_wasm_decoder_bg.wasm', url)) });
    return module;
}

describe('global staged browser codecs', () => {
    it.each([44100, 48000, 88200, 96000])(
        'keeps real WAV/Vorbis at %i Hz and feeds Opus direct absolute 48k PCM',
        async (rate) => {
            useRealOggWorkerTransport();
            const source = toneSource(rate, 2, rate + 137);
            const original = source.pcm.map((channel) => channel.slice());
            const sink = browserOutput();
            // Return to the original rate after Opus too: never cascade a converted source.
            const output = await streamExport(settings(['wav', 'opus', 'ogg']));
            await output.writeAudio({ source, name: 'mix', onProgress: () => {}, onLimited: () => {} });
            await output.commit(() => {});
            const entries = unzipSync(joinBytes(sink.chunks));
            expect(Object.keys(entries)).toEqual(['mix.wav', 'mix.opus', 'mix.ogg']);
            const decoded = await decoder();
            for (const format of ['wav', 'ogg']) {
                const actual = decoded.decode_audio_bytes(entries[`mix.${format}`]!);
                expect(actual.sample_rate).toBe(rate);
                expect(actual.channels).toBe(2);
                expect(actual.total_frames).toBe(source.length);
                const pcm = actual.take_samples();
                for (let channel = 0; channel < 2; channel++) {
                    let referenceEnergy = 0,
                        actualEnergy = 0,
                        projection = 0;
                    for (let frame = 256; frame < source.length - 128; frame++) {
                        const reference = original[channel]![frame]!,
                            value = pcm[frame * 2 + channel]!;
                        referenceEnergy += reference * reference;
                        actualEnergy += value * value;
                        projection += reference * value;
                    }
                    expect(Math.abs(10 * Math.log10(actualEnergy / referenceEnergy))).toBeLessThanOrEqual(0.5);
                    expect(projection / Math.sqrt(actualEnergy * referenceEnergy)).toBeGreaterThan(0.98);
                }
            }
            const direct = createDeliveryPcmSource({ source, sampleRate: 48000, channels: 2 });
            let frames = 0;
            const opusWorker = OggCodecTestWorker.instances[0]!;
            for (const request of opusWorker.requests) {
                if (request.kind !== 'encode') {
                    continue;
                }
                expect(request.channels).toEqual(
                    readExportPcmBlock({ source: direct, start: frames, length: request.channels[0]!.length })
                );
                frames += request.channels[0]!.length;
            }
            expect(frames).toBe(Math.round((source.length * 48000) / rate));
            const pages = oggPages(entries['mix.opus']!);
            const header = new DataView(pages[0]!.body.buffer);
            expect(header.getUint32(12, true)).toBe(48000);
            expect(pages.at(-1)!.granule - BigInt(header.getUint16(10, true))).toBe(BigInt(frames));
            expect(source.pcm).toEqual(original);
            expect(sink.close).toHaveBeenCalledTimes(1);
            expect(OggCodecTestWorker.instances.map((worker) => worker.terminations)).toEqual([1, 1]);
        }
    );

    it('prepares normalization from actual converted PCM without double gain', async () => {
        useRealOggWorkerTransport();
        const source = toneSource(96000, 2, 96000);
        const sink = browserOutput();
        const { prepareDeliveryTarget } = await import('../prepareDeliveryTarget');
        const expected = await prepareDeliveryTarget({
            source,
            target: { sampleRate: 48000, channels: 2, normalization: 'r128', targetLufs: -20, ceilingDbTp: -1 },
            checkCancelled: () => {},
        });
        const { createPcmBlockReader } = await import('../../../repositories/audioEncoders/createPcmBlockReader');
        const pcm = createPcmBlockReader({ source: expected.source, bitDepth: 32, dither: { mode: 'none' } });
        const output = await streamExport({
            ...settings(['opus']),
            normalization: { targetLufs: -20, ceilingDbTp: -1 },
        });
        await output.writeAudio({ source, name: 'mix', onProgress: () => {}, onLimited: () => {} });
        await output.commit(() => {});
        for (const request of OggCodecTestWorker.instances[0]!.requests) {
            if (request.kind === 'encode') {
                expect(request.channels).toEqual(pcm.read(request.channels[0]!.length).channels);
            }
        }
        expect(unzipSync(joinBytes(sink.chunks))['mix.opus']).toBeDefined();
    });

    it('holds the real codec and later format behind a sink write, then cancels without commit', async () => {
        useRealOggWorkerTransport();
        const entered = deferred(),
            release = deferred();
        const sink = browserOutput(async (bytes) => {
            if (String.fromCharCode(...bytes.subarray(0, 4)) === 'OggS') {
                entered.resolve();
                await release.promise;
            }
        });
        const controller = new AbortController();
        const checkCancelled = () => {
            if (controller.signal.aborted) {
                throw new Error('Export cancelled');
            }
        };
        const output = await streamExport({ ...settings(['opus', 'ogg']), signal: controller.signal, checkCancelled });
        // Let ZIP entry headers drain; hold the actual encoded output write.
        const operation = output.writeAudio({
            source: toneSource(),
            name: 'mix',
            onProgress: () => {},
            onLimited: () => {},
        });
        const rejected = expect(operation).rejects.toThrow('cancelled');
        await entered.promise;
        expect(OggCodecTestWorker.instances).toHaveLength(1);
        controller.abort();
        release.resolve();
        await rejected;
        await output.abort();
        expect(sink.close).not.toHaveBeenCalled();
        expect(sink.abort).toHaveBeenCalledTimes(1);
        expect(OggCodecTestWorker.instances[0]!.terminations).toBe(1);
    });
});

describe('multi-target actual output', () => {
    it.each(['targets', 'legacy'] as const)(
        'refuses an unshipped format on the %s route before opening storage',
        async (route) => {
            const picker = vi.fn();
            vi.stubGlobal('window', { showSaveFilePicker: picker });
            const formats: ('wav' | 'mp3' | 'flac')[] = ['wav'];
            Reflect.set(formats, '0', 'aac');
            const settings = { formats, bitDepth: 24 as const, mp3BitRate: 192, dither: { mode: 'none' as const } };
            const target = {
                ...DELIVERY_PRESETS[2].settings,
                ...settings,
                id: 'target',
                name: 'Target',
                sampleRate: 48000,
                metadata: undefined,
            };
            const input = {
                destination: {
                    kind: 'browser' as const,
                    suggestedName: 'mix.aac',
                    extension: '.aac',
                    mime: 'audio/aac',
                    archive: false,
                },
                checkCancelled: () => {},
            };
            await expect(
                streamExport(route === 'targets' ? { ...input, targets: [target] } : { ...input, ...settings })
            ).rejects.toThrow('Unsupported delivery format.');
            expect(picker).not.toHaveBeenCalled();
        }
    );
    it('writes distinct same-format targets with real rate/channel/duration conversion and independent gain', async () => {
        const samples = Float32Array.from(
            { length: 96000 },
            (_, frame) => 0.1 * Math.sin((2 * Math.PI * 1000 * frame) / 48000)
        );
        const source = {
            length: samples.length,
            sampleRate: 48000,
            numberOfChannels: 2,
            getChannelData: () => samples,
        };
        const chunks: Uint8Array[] = [];
        const close = vi.fn(async () => {});
        vi.stubGlobal('window', {
            showSaveFilePicker: async () => ({
                createWritable: async () => ({
                    write: async (bytes: Uint8Array) => {
                        chunks.push(bytes.slice());
                    },
                    close,
                    abort: async () => {},
                }),
            }),
        });
        const targets = resolveDeliveryTargets({
            targets: [-14, -20].map((lufs, index) => ({
                id: `target-${index}`,
                name: `Target ${index}`,
                settings: {
                    ...DELIVERY_PRESETS[2].settings,
                    sampleRate: index === 0 ? 48000 : 44100,
                    channels: index === 0 ? (2 as const) : (1 as const),
                    targetLufs: lufs,
                },
                dither: { mode: 'none' as const },
            })),
        });
        const output = await streamExport({
            targets,
            destination: {
                kind: 'browser',
                suggestedName: 'targets.zip',
                extension: '.zip',
                mime: 'application/zip',
                archive: true,
            },
            checkCancelled: () => {},
        });
        await output.writeAudio({ source, name: 'mix', onProgress: () => {}, onLimited: () => {} });
        await output.commit(() => {});
        const zip = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.length, 0));
        let cursor = 0;
        for (const chunk of chunks) {
            zip.set(chunk, cursor);
            cursor += chunk.length;
        }
        const entries = unzipSync(zip);
        expect(Object.keys(entries)).toEqual(['mix__target-0.wav', 'mix__target-1.wav']);
        const peaks: number[] = [];
        for (let index = 0; index < 2; index++) {
            const bytes = entries[`mix__target-${index}.wav`]!;
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const channels = index === 0 ? 2 : 1;
            const rate = index === 0 ? 48000 : 44100;
            expect(view.getUint16(22, true)).toBe(channels);
            expect(view.getUint32(24, true)).toBe(rate);
            expect((bytes.length - 44) / (3 * channels)).toBe(2 * rate);
            let peak = 0;
            let sinePower = 0;
            let errorPower = 0;
            for (let frame = 256; frame < 2 * rate - 256; frame++) {
                const offset = 44 + frame * channels * 3;
                const sample =
                    (view.getUint8(offset) | (view.getUint8(offset + 1) << 8) | (view.getInt8(offset + 2) << 16)) /
                    8388608;
                peak = Math.max(peak, Math.abs(sample));
                const sine = Math.sin((2 * Math.PI * 1000 * frame) / rate);
                sinePower += sample * sine;
            }
            // Project the decoded PCM onto the requested 1kHz tone; a header-only rate
            // substitution leaves a different frequency and fails this actual-sample oracle.
            const amplitude = (sinePower * 2) / (2 * rate - 512);
            for (let frame = 256; frame < 2 * rate - 256; frame++) {
                const offset = 44 + frame * channels * 3;
                const sample =
                    (view.getUint8(offset) | (view.getUint8(offset + 1) << 8) | (view.getInt8(offset + 2) << 16)) /
                    8388608;
                errorPower += (sample - amplitude * Math.sin((2 * Math.PI * 1000 * frame) / rate)) ** 2;
            }
            expect(errorPower / (2 * rate - 512)).toBeLessThan(amplitude ** 2 * 0.00001);
            peaks.push(peak);
        }
        // Mono has one programme channel instead of two, so its -20 LUFS target needs3dB more
        // per-channel level than the corresponding stereo target at the same loudness.
        expect(20 * Math.log10(peaks[0]! / peaks[1]!)).toBeCloseTo(6 - 10 * Math.log10(2), 1);
        expect(close).toHaveBeenCalledTimes(1);
        expect(samples[7]).toBeCloseTo(0.1 * Math.sin((2 * Math.PI * 1000 * 7) / 48000), 7);
    });
    it('limits each target to its own true peak ceiling and reports only the limited target', async () => {
        const samples = Float32Array.from(
            { length: 96000 },
            (_, frame) => 0.1 * Math.sin((2 * Math.PI * 1000 * frame) / 48000)
        );
        const source = {
            length: samples.length,
            sampleRate: 48000,
            numberOfChannels: 2,
            getChannelData: () => samples,
        };
        const { chunks } = browserOutput();
        const targets = resolveDeliveryTargets({
            targets: [-1, -10].map((ceilingDbTp, index) => ({
                id: `ceiling-${index}`,
                name: `Ceiling ${index}`,
                settings: {
                    ...DELIVERY_PRESETS[2].settings,
                    sampleRate: 48000,
                    channels: 2 as const,
                    targetLufs: -6,
                    ceilingDbTp,
                },
                dither: { mode: 'none' as const },
            })),
        });
        const output = await streamExport({
            targets,
            destination: {
                kind: 'browser',
                suggestedName: 'ceilings.zip',
                extension: '.zip',
                mime: 'application/zip',
                archive: true,
            },
            checkCancelled: () => {},
        });
        const onLimited = vi.fn();
        await output.writeAudio({ source, name: 'mix', onProgress: () => {}, onLimited });
        await output.commit(() => {});
        const entries = unzipSync(joinBytes(chunks));
        const peakDb = (id: string) => {
            const bytes = entries[`mix__${id}.wav`]!;
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            let peak = 0;
            for (let offset = 44; offset + 2 < bytes.length; offset += 3) {
                const sample =
                    (view.getUint8(offset) | (view.getUint8(offset + 1) << 8) | (view.getInt8(offset + 2) << 16)) /
                    8388608;
                peak = Math.max(peak, Math.abs(sample));
            }
            return 20 * Math.log10(peak);
        };
        // A 1 kHz sine at -6 LUFS peaks near -5 dBFS: under a -1 dBTP ceiling, over a -10 dBTP one.
        expect(peakDb('ceiling-0')).toBeGreaterThan(-8);
        expect(peakDb('ceiling-1')).toBeLessThanOrEqual(-10);
        expect(peakDb('ceiling-1')).toBeGreaterThan(-11);
        expect(onLimited).toHaveBeenCalledTimes(1);
        expect(onLimited).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'ceiling-1', ceilingDbTp: -10 }),
            'ceiling'
        );
    });
    it('feeds a target Opus pass 48 kHz PCM while its other formats keep the target rate', async () => {
        useRealOggWorkerTransport();
        const source = toneSource(96000, 2, 96000);
        const sink = browserOutput();
        const targets = resolveDeliveryTargets({
            targets: [
                {
                    id: 'web',
                    name: 'Web',
                    settings: {
                        ...DELIVERY_PRESETS[2].settings,
                        formats: ['wav', 'opus', 'ogg'],
                        sampleRate: 44100,
                        channels: 1,
                        normalization: 'off',
                    },
                    dither: { mode: 'none' },
                },
            ],
        });
        const output = await streamExport({
            targets,
            destination: {
                kind: 'browser',
                suggestedName: 'mix.zip',
                extension: '.zip',
                mime: 'application/zip',
                archive: true,
            },
            checkCancelled: () => {},
        });
        await output.writeAudio({ source, name: 'mix', onProgress: () => {}, onLimited: () => {} });
        await output.commit(() => {});
        const entries = unzipSync(joinBytes(sink.chunks));
        expect(Object.keys(entries)).toEqual(['mix.wav', 'mix.opus', 'mix.ogg']);
        const decoded = await decoder();
        for (const format of ['wav', 'ogg']) {
            const actual = decoded.decode_audio_bytes(entries[`mix.${format}`]!);
            expect(actual.sample_rate).toBe(44100);
            expect(actual.channels).toBe(1);
        }
        const direct = createDeliveryPcmSource({ source, sampleRate: 48000, channels: 1 });
        let frames = 0;
        for (const request of OggCodecTestWorker.instances[0]!.requests) {
            if (request.kind === 'encode') {
                expect(request.channels).toEqual(
                    readExportPcmBlock({ source: direct, start: frames, length: request.channels[0]!.length })
                );
                frames += request.channels[0]!.length;
            }
        }
        expect(frames).toBe(48000);
        const header = new DataView(oggPages(entries['mix.opus']!)[0]!.body.buffer);
        expect(header.getUint32(12, true)).toBe(48000);
    });
    it('keeps Unicode episode tags in only the actual MP3 entry and independently decodes its payload', async () => {
        const chunks: Uint8Array[] = [];
        vi.stubGlobal('window', {
            showSaveFilePicker: async () => ({
                createWritable: async () => ({
                    write: async (bytes: Uint8Array) => {
                        chunks.push(bytes.slice());
                    },
                    close: async () => {},
                    abort: async () => {},
                }),
            }),
        });
        const targets = resolveDeliveryTargets({
            targets: [
                {
                    id: 'podcast',
                    name: 'Podcast',
                    settings: DELIVERY_PRESETS[3].settings,
                    dither: { mode: 'none' },
                    metadata: { title: 'Épisode 🌊', artist: 'José', description: '音楽' },
                },
                { id: 'game', name: 'Game', settings: DELIVERY_PRESETS[4].settings, dither: { mode: 'none' } },
            ],
        });
        const output = await streamExport({
            targets,
            destination: {
                kind: 'browser',
                archive: true,
                extension: '.zip',
                mime: 'application/zip',
                suggestedName: 'episode.zip',
            },
            checkCancelled: () => {},
        });
        const samples = Float32Array.from(
            { length: 48000 },
            (_, frame) => 0.1 * Math.sin((2 * Math.PI * 1000 * frame) / 48000)
        );
        await output.writeAudio({
            source: { length: samples.length, numberOfChannels: 2, sampleRate: 48000, getChannelData: () => samples },
            name: 'mix',
            onProgress: () => {},
            onLimited: () => {},
        });
        await output.commit(() => {});
        const archive = new Uint8Array(chunks.reduce((n, b) => n + b.length, 0));
        let offset = 0;
        for (const b of chunks) {
            archive.set(b, offset);
            offset += b.length;
        }
        const files = unzipSync(archive);
        const mp3 = files['mix__podcast.mp3']!;
        expect(new TextDecoder().decode(mp3.subarray(0, 3))).toBe('ID3');
        expect(new TextDecoder().decode(files['mix__game.wav']!.subarray(0, 4))).toBe('RIFF');
        const tags: Record<string, string> = {};
        let cursor = 10;
        const tagLength = ((mp3[6]! << 21) | (mp3[7]! << 14) | (mp3[8]! << 7) | mp3[9]!) + 10;
        while (cursor < tagLength) {
            const id = new TextDecoder().decode(mp3.subarray(cursor, cursor + 4));
            const length =
                (mp3[cursor + 4]! << 21) | (mp3[cursor + 5]! << 14) | (mp3[cursor + 6]! << 7) | mp3[cursor + 7]!;
            const textStart = cursor + 10 + (id === 'COMM' ? 5 : 1);
            tags[id] = new TextDecoder().decode(mp3.subarray(textStart, cursor + 10 + length));
            cursor += 10 + length;
        }
        expect(tags).toMatchObject({ TIT2: 'Épisode 🌊', TPE1: 'José', COMM: '音楽' });
        const url = pathToFileURL(resolve(process.cwd(), 'public/wasm/daw-wasm-decoder/daw_wasm_decoder.js'));
        const decoder: {
            initSync: (input: { module: Uint8Array }) => unknown;
            decode_audio_bytes: (bytes: Uint8Array) => {
                channels: number;
                sample_rate: number;
                total_frames: number;
                decode_warning_count: number;
            };
        } = await import(/* @vite-ignore */ url.href);
        decoder.initSync({ module: await readFile(new URL('daw_wasm_decoder_bg.wasm', url)) });
        const decoded = decoder.decode_audio_bytes(mp3);
        expect(decoded.channels).toBe(2);
        expect(decoded.sample_rate).toBe(44100);
        expect(decoded.decode_warning_count).toBe(0);
        expect(decoded.total_frames).toBe(44100);
    });
    it('awaits the real writable before beginning a later target and aborts cancellation', async () => {
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        let writes = 0;
        let cancelled = false;
        const abort = vi.fn(async () => {});
        vi.stubGlobal('window', {
            showSaveFilePicker: async () => ({
                createWritable: async () => ({
                    write: async () => {
                        writes++;
                        await held;
                    },
                    close: async () => {},
                    abort,
                }),
            }),
        });
        const targets = resolveDeliveryTargets({
            targets: [0, 1].map((index) => ({
                id: `target-${index}`,
                name: 'Target',
                settings: { ...DELIVERY_PRESETS[2].settings, normalization: 'off' as const },
                dither: { mode: 'none' as const },
            })),
        });
        const output = await streamExport({
            targets,
            destination: {
                kind: 'browser',
                suggestedName: 'two.zip',
                extension: '.zip',
                mime: 'application/zip',
                archive: true,
            },
            checkCancelled: () => {
                if (cancelled) {
                    throw new Error('Export cancelled');
                }
            },
        });
        const samples = new Float32Array(4800);
        const read = vi.fn(() => samples);
        const task = output.writeAudio({
            source: {
                length: 4800,
                numberOfChannels: 2,
                sampleRate: 48000,
                getChannelData: read,
            },
            name: 'mix',
            onProgress: () => {},
            onLimited: () => {},
        });
        await vi.waitFor(() => expect(writes).toBe(1));
        // Two4096-bounded windows x two channels from only the first target.
        // Eagerly preparing the later target would double these actual source reads.
        expect(read).toHaveBeenCalledTimes(4);
        cancelled = true;
        release();
        await expect(task).rejects.toThrow('Export cancelled');
        await output.abort();
        expect(abort).toHaveBeenCalledTimes(1);
    });
});

describe('WAV loudness reports in the browser archive', () => {
    const zipDestination = {
        kind: 'browser' as const,
        suggestedName: 'stems.zip',
        extension: '.zip',
        mime: 'application/zip',
        archive: true,
    };

    async function writeStems(output: Awaited<ReturnType<typeof streamExport>>) {
        await output.writeAudio({
            source: reportStem(0),
            name: 'Kick',
            stemId: 'track-kick',
            onProgress: () => {},
            onLimited: () => {},
        });
        await output.writeAudio({
            source: reportStem(11),
            name: 'Snare',
            stemId: 'track-snare',
            onProgress: () => {},
            onLimited: () => {},
        });
    }

    it('pairs each target its own report', async () => {
        const sink = browserOutput();
        const targets = twoWavReportTargets();
        const output = await streamExport({
            targets,
            destination: zipDestination,
            checkCancelled: () => {},
            includeWavLoudnessReports: true,
            exportMode: 'stems',
        });
        await output.writeAudio({
            source: reportStem(0),
            name: 'Kick',
            stemId: 'track-kick',
            onProgress: () => {},
            onLimited: () => {},
        });
        await output.commit(() => {});
        const entries = unzipSync(joinBytes(sink.chunks));
        expect(Object.keys(entries)).toEqual([
            'Kick__a.wav',
            'Kick__a.wav.loudness.json',
            'Kick__b.wav',
            'Kick__b.wav.loudness.json',
        ]);
        for (const target of targets) {
            const audioFile = `Kick__${target.id}.wav`;
            expectReportDescribes(
                entries[`${audioFile}.loudness.json`] ?? new Uint8Array(),
                entries[audioFile] ?? new Uint8Array(),
                audioFile,
                'track-kick',
                target
            );
        }
        expect(output.reportedFiles()).toBe(2);
    });

    it('pairs a report with each WAV stem inside the browser archive', async () => {
        const sink = browserOutput();
        const output = await streamExport({
            targets: wavReportTargets(),
            destination: zipDestination,
            checkCancelled: () => {},
            includeWavLoudnessReports: true,
            exportMode: 'stems',
        });
        await writeStems(output);
        await output.commit(() => {});
        const entries = unzipSync(joinBytes(sink.chunks));
        expect(Object.keys(entries)).toEqual([
            'Kick.wav',
            'Kick.wav.loudness.json',
            'Snare.wav',
            'Snare.wav.loudness.json',
        ]);
        expectReportDescribes(entries['Kick.wav.loudness.json']!, entries['Kick.wav']!, 'Kick.wav', 'track-kick');
        expectReportDescribes(entries['Snare.wav.loudness.json']!, entries['Snare.wav']!, 'Snare.wav', 'track-snare');
        expect(output.reportedFiles()).toBe(2);
    });

    it('reports a 32-bit float stem whose WAV carries a fact chunk', async () => {
        const sink = browserOutput();
        const output = await streamExport({
            targets: wavReportTargets({ bitDepth: 32 }),
            destination: zipDestination,
            checkCancelled: () => {},
            includeWavLoudnessReports: true,
            exportMode: 'stems',
        });
        await output.writeAudio({
            source: reportStem(11),
            name: 'Kick',
            stemId: 'track-kick',
            onProgress: () => {},
            onLimited: () => {},
        });
        await output.commit(() => {});
        const entries = unzipSync(joinBytes(sink.chunks));
        const wav = entries['Kick.wav']!;
        const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
        const id = (offset: number) => new TextDecoder().decode(wav.subarray(offset, offset + 4));
        // RIFF header, 18-byte fmt chunk, then the fact chunk and data.
        expect([id(38), view.getUint32(42, true), view.getUint32(46, true), id(50)]).toEqual([
            'fact',
            4,
            48011,
            'data',
        ]);
        const report: unknown = JSON.parse(new TextDecoder().decode(entries['Kick.wav.loudness.json']));
        expect(report).toMatchObject({
            stemId: 'track-kick',
            wav: {
                encoding: 'IEEE_FLOAT',
                bitDepth: 32,
                frames: 48011,
                bytes: wav.length,
                md5: createHash('md5').update(wav).digest('hex'),
            },
        });
        expect(output.reportedFiles()).toBe(1);
    });

    it.each([
        [32, []],
        [24, [{ fileName: 'Kick.wav', gain: 0.5 }]],
    ] as const)('reports the true peak of the %i-bit bytes of a stem with overs', async (bitDepth, lowered) => {
        const sink = browserOutput();
        const output = await streamExport({
            targets: wavReportTargets({ bitDepth }),
            destination: zipDestination,
            checkCancelled: () => {},
            includeWavLoudnessReports: true,
            exportMode: 'stems',
        });
        const samples = Float32Array.from(
            { length: 48000 },
            (_, frame) => 2 * Math.sin((2 * Math.PI * 1000 * frame) / 48000)
        );
        const written = await output.writeAudio({
            source: { length: samples.length, numberOfChannels: 2, sampleRate: 48000, getChannelData: () => samples },
            name: 'Kick',
            stemId: 'track-kick',
            onProgress: () => {},
            onLimited: () => {},
        });
        await output.commit(() => {});
        const entries = unzipSync(joinBytes(sink.chunks));
        const decoded = (await decoder()).decode_audio_bytes(entries['Kick.wav']!).take_samples();
        const channels = [0, 1].map((channel) =>
            Float32Array.from({ length: samples.length }, (_, frame) => decoded[frame * 2 + channel]!)
        );
        const filePeakDb = 20 * Math.log10(measureTruePeak({ channels, length: samples.length }));
        const report: WavLoudnessReport = JSON.parse(new TextDecoder().decode(entries['Kick.wav.loudness.json']));

        expect(written.lowered).toEqual(lowered);
        expect(report.truePeak).toEqual({ value: expect.closeTo(filePeakDb, 6), unit: 'dBTP' });
        // A 2.0 peak is +6 dB over full scale when kept, and near 0 dBTP when scaled down.
        expect(filePeakDb > 5).toBe(bitDepth === 32);
    });

    it.each([
        ['a mixdown', { exportMode: 'mixdown' as const }],
        ['an MP3 beside the WAV', { targets: wavReportTargets({ formats: ['wav', 'mp3'] }) }],
        ['a FLAC-only target', { targets: wavReportTargets({ formats: ['flac'] }) }],
        ['an unsupported rate', { targets: wavReportTargets({ sampleRate: 22050 }) }],
        ['more than two channels', { targets: wavReportTargets({ channels: 6 }) }],
    ])('refuses %s before opening the save picker', async (_case, override) => {
        const picker = vi.fn();
        vi.stubGlobal('window', { showSaveFilePicker: picker });
        await expect(
            streamExport({
                targets: wavReportTargets(),
                destination: zipDestination,
                checkCancelled: () => {},
                includeWavLoudnessReports: true,
                exportMode: 'stems',
                ...override,
            })
        ).rejects.toThrow(/WAV loudness reports/);
        expect(picker).not.toHaveBeenCalled();
    });

    it('refuses reports for settings that carry no explicit delivery targets', async () => {
        const picker = vi.fn();
        vi.stubGlobal('window', { showSaveFilePicker: picker });
        await expect(
            streamExport({ ...settings(['wav']), includeWavLoudnessReports: true, exportMode: 'stems' })
        ).rejects.toThrow(/WAV loudness reports/);
        expect(picker).not.toHaveBeenCalled();
    });

    it('writes only the WAV stems, in the same order, when reports are off', async () => {
        const sink = browserOutput();
        const progress: string[] = [];
        const output = await streamExport({
            targets: wavReportTargets(),
            destination: zipDestination,
            checkCancelled: () => {},
        });
        for (const name of ['Kick', 'Snare']) {
            await output.writeAudio({
                source: reportStem(0),
                name,
                onProgress: (format, fraction) => progress.push(`${name}:${format}:${fraction}`),
                onLimited: () => {},
            });
        }
        await output.commit(() => {});
        expect(Object.keys(unzipSync(joinBytes(sink.chunks)))).toEqual(['Kick.wav', 'Snare.wav']);
        expect(progress.at(-1)).toBe('Snare:wav:1');
        expect(output.reportedFiles()).toBe(0);
    });
});

describe('peaks above full scale', () => {
    beforeEach(useRealOggWorkerTransport);

    /** A quiet bed with two overs; its sample peak is 2.5. */
    const hotSamples = (length: number) => {
        const samples = Float32Array.from({ length }, (_, frame) => 0.25 * Math.sin(frame / 7));
        samples[7] = 2.5;
        samples[9] = -1.5;
        return samples;
    };

    /** Export one stereo source to a float WAV, a 16-bit WAV and every 24-bit format. */
    async function exportAllFormats(samples: Float32Array, normalization: 'off' | 'r128') {
        const sink = browserOutput();
        const output = await streamExport({
            targets: wavReportTargets({ normalization, dither: { mode: 'none' } }).flatMap((base): (typeof base)[] => [
                { ...base, id: 'float', bitDepth: 32 },
                { ...base, id: 'pcm16', bitDepth: 16 },
                { ...base, id: 'pcm24', formats: ['wav', 'flac', 'mp3', 'ogg', 'opus'] },
            ]),
            destination: {
                kind: 'browser',
                suggestedName: 'mix.zip',
                extension: '.zip',
                mime: 'application/zip',
                archive: true,
            },
            checkCancelled: () => {},
        });
        const { lowered } = await output.writeAudio({
            source: { length: samples.length, numberOfChannels: 2, sampleRate: 48000, getChannelData: () => samples },
            name: 'mix',
            onProgress: () => {},
            onLimited: () => {},
        });
        await output.commit(() => {});
        const wav = unzipSync(joinBytes(sink.chunks))['mix__float.wav']!;
        const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
        // 58 header bytes: RIFF, the 18-byte fmt chunk, fact and the data header.
        const left = Float32Array.from({ length: samples.length }, (_, frame) => view.getFloat32(58 + frame * 8, true));
        return { lowered, left };
    }

    it('keeps the float WAV exact and reports each integer and lossy file it lowered', async () => {
        const samples = hotSamples(4800);

        const { lowered, left } = await exportAllFormats(samples, 'off');

        expect(left).toEqual(samples);
        expect(lowered).toEqual(
            [
                'mix__pcm16.wav',
                'mix__pcm24.wav',
                'mix__pcm24.flac',
                'mix__pcm24.mp3',
                'mix__pcm24.ogg',
                'mix__pcm24.opus',
            ].map((fileName) => ({ fileName, gain: 1 / 2.5 }))
        );
    });

    it('still scales a normalised programme too short to measure and reports nothing', async () => {
        const { lowered, left } = await exportAllFormats(hotSamples(100), 'r128');

        expect(left[7]).toBe(1);
        expect(left[9]).toBeCloseTo(-0.6, 6);
        expect(lowered).toEqual([]);
    });

    it('reports nothing for a mix below full scale', async () => {
        const samples = Float32Array.from({ length: 4800 }, (_, frame) => 0.25 * Math.sin(frame / 7));

        const { lowered, left } = await exportAllFormats(samples, 'off');

        expect(left).toEqual(samples);
        expect(lowered).toEqual([]);
    });
});

describe('loudness-normalised stem exports', () => {
    beforeEach(useRealOggWorkerTransport);

    function stemTone(hz: number, amplitude: number, frames = 48_000) {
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
            getChannelData: (channel: number) => pcm[channel]!,
        };
    }

    function interleaveStem(pcm: readonly Float32Array[], length: number): Float32Array {
        return Float32Array.from({ length: length * 2 }, (_, index) => pcm[index % 2]![Math.floor(index / 2)]!);
    }

    function gainBetween(written: Float32Array, source: Float32Array): number {
        let dot = 0;
        let energy = 0;
        for (let i = 0; i < written.length; i++) {
            dot += written[i]! * source[i]!;
            energy += source[i]! * source[i]!;
        }
        return dot / energy;
    }

    it('applies one mix-derived gain across stems for all formats and sums to -14 LUFS', async () => {
        const storage = installStemSpoolStorage();
        try {
            const sink = browserOutput();
            const quiet = stemTone(431, 0.02);
            const loud = stemTone(733, 0.1);
            const targets = resolveDeliveryTargets({
                targets: [
                    {
                        id: 'pcm24',
                        name: 'All 24-bit',
                        settings: {
                            formats: ['wav', 'flac', 'mp3', 'ogg', 'opus'],
                            sampleRate: 48_000,
                            bitDepth: 24,
                            channels: 2,
                            mp3BitRate: 192,
                            normalization: 'r128',
                            targetLufs: -14,
                            ceilingDbTp: -1,
                        },
                        dither: { mode: 'none' },
                    },
                    {
                        id: 'float32',
                        name: 'Float 32',
                        settings: {
                            formats: ['wav'],
                            sampleRate: 48_000,
                            bitDepth: 32,
                            channels: 2,
                            mp3BitRate: 192,
                            normalization: 'r128',
                            targetLufs: -14,
                            ceilingDbTp: -1,
                        },
                        dither: { mode: 'none' },
                    },
                ],
            });
            const output = await streamExport({
                targets,
                destination: {
                    kind: 'browser',
                    suggestedName: 'stems.zip',
                    extension: '.zip',
                    mime: 'application/zip',
                    archive: true,
                },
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
            await stemSet.plan({ stemCount: 2, frameCount: quiet.length, channelCount: 2 });
            await stemSet.add(quiet, { name: 'Quiet', stemId: 'quiet', index: 0, total: 2 });
            await stemSet.add(loud, { name: 'Loud', stemId: 'loud', index: 1, total: 2 });
            await stemSet.writeHeld();
            await output.commit(() => {});
            await stemSet.dispose();

            const entries = unzipSync(joinBytes(sink.chunks));
            expect(Object.keys(entries)).toEqual(
                expect.arrayContaining([
                    'Quiet__pcm24.wav',
                    'Quiet__pcm24.flac',
                    'Quiet__pcm24.mp3',
                    'Quiet__pcm24.ogg',
                    'Quiet__pcm24.opus',
                    'Quiet__float32.wav',
                    'Loud__pcm24.wav',
                    'Loud__pcm24.flac',
                    'Loud__pcm24.mp3',
                    'Loud__pcm24.ogg',
                    'Loud__pcm24.opus',
                    'Loud__float32.wav',
                ])
            );

            const wasmDecoder = await decoder();
            for (const targetId of ['pcm24', 'float32'] as const) {
                const quietDecoded = wasmDecoder.decode_audio_bytes(entries[`Quiet__${targetId}.wav`]!).take_samples();
                const loudDecoded = wasmDecoder.decode_audio_bytes(entries[`Loud__${targetId}.wav`]!).take_samples();
                const quietGain = gainBetween(quietDecoded, interleaveStem(quiet.pcm, quiet.length));
                const loudGain = gainBetween(loudDecoded, interleaveStem(loud.pcm, loud.length));
                expect(quietGain).toBeCloseTo(loudGain, 4);

                const summed = [0, 1].map((channel) =>
                    Float32Array.from(
                        { length: quiet.length },
                        (_, frame) => quietDecoded[frame * 2 + channel]! + loudDecoded[frame * 2 + channel]!
                    )
                );
                const lufs = measureIntegratedLoudness({ channels: summed, length: quiet.length, sampleRate: 48_000 });
                expect(lufs).toBeCloseTo(-14, 1);
            }
            for (const [format, precision] of [
                ['flac', 4],
                ['ogg', 2],
            ] as const) {
                const quietDecoded = wasmDecoder.decode_audio_bytes(entries[`Quiet__pcm24.${format}`]!).take_samples();
                const loudDecoded = wasmDecoder.decode_audio_bytes(entries[`Loud__pcm24.${format}`]!).take_samples();
                expect(gainBetween(quietDecoded, interleaveStem(quiet.pcm, quiet.length))).toBeCloseTo(
                    gainBetween(loudDecoded, interleaveStem(loud.pcm, loud.length)),
                    precision
                );
            }
            expect(storage.files()).toEqual([]);
        } finally {
            storage.restore();
        }
    });

    it('writes matching WAV loudness reports for normalised stems summed to -14 LUFS', async () => {
        const storage = installStemSpoolStorage();
        try {
            const sink = browserOutput();
            const quiet = stemTone(431, 0.02);
            const loud = stemTone(733, 0.1);
            const targets = wavReportTargets({
                normalization: 'r128',
                targetLufs: -14,
                ceilingDbTp: -1,
                dither: { mode: 'none' },
            });
            const output = await streamExport({
                targets,
                destination: {
                    kind: 'browser',
                    suggestedName: 'stems.zip',
                    extension: '.zip',
                    mime: 'application/zip',
                    archive: true,
                },
                includeWavLoudnessReports: true,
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
            await stemSet.plan({ stemCount: 2, frameCount: quiet.length, channelCount: 2 });
            await stemSet.add(quiet, { name: 'Quiet', stemId: 'track-quiet', index: 0, total: 2 });
            await stemSet.add(loud, { name: 'Loud', stemId: 'track-loud', index: 1, total: 2 });
            await stemSet.writeHeld();
            await output.commit(() => {});
            await stemSet.dispose();

            const entries = unzipSync(joinBytes(sink.chunks));
            expectReportDescribes(
                entries['Quiet.wav.loudness.json']!,
                entries['Quiet.wav']!,
                'Quiet.wav',
                'track-quiet',
                targets[0]
            );
            expectReportDescribes(
                entries['Loud.wav.loudness.json']!,
                entries['Loud.wav']!,
                'Loud.wav',
                'track-loud',
                targets[0]
            );

            const wasmDecoder = await decoder();
            const quietDecoded = wasmDecoder.decode_audio_bytes(entries['Quiet.wav']!).take_samples();
            const loudDecoded = wasmDecoder.decode_audio_bytes(entries['Loud.wav']!).take_samples();
            expect(gainBetween(quietDecoded, interleaveStem(quiet.pcm, quiet.length))).toBeCloseTo(
                gainBetween(loudDecoded, interleaveStem(loud.pcm, loud.length)),
                4
            );
            const summed = [0, 1].map((channel) =>
                Float32Array.from(
                    { length: quiet.length },
                    (_, frame) => quietDecoded[frame * 2 + channel]! + loudDecoded[frame * 2 + channel]!
                )
            );
            expect(
                measureIntegratedLoudness({ channels: summed, length: quiet.length, sampleRate: 48_000 })
            ).toBeCloseTo(-14, 1);
            expect(output.reportedFiles()).toBe(2);
        } finally {
            storage.restore();
        }
    });
});
