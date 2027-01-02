import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { measureIntegratedLoudness } from '#/utils/audioMetering/measureIntegratedLoudness';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { installStemSpoolStorage } from '../../../__tests__/installStemSpoolStorage';
import { joinBytes, useRealOggWorkerTransport } from '../../../testing/oggCodecTestWorker';
import { ExportDialog } from '../ExportDialog';

type Stem = {
    id: string;
    length: number;
    sampleRate: number;
    numberOfChannels: number;
    duration: number;
    pcm: Float32Array[];
    getChannelData: (channel: number) => Float32Array;
};

type StemRun = {
    onStemPlan?: (ids: string[], shape: { frameCount: number; channelCount: number }) => void | Promise<void>;
    onStem?: (id: string, buffer: Stem, index: number, total: number) => Promise<void>;
    onWarning?: (message: string) => void;
    sampleRate: number;
};

const render_ = vi.hoisted(() => ({
    stems: [] as unknown[],
    failed: [] as string[],
    rendered: [] as string[],
    warnings: [] as string[],
    cancelled: false,
    afterStem: undefined as (() => void) | undefined,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    cancelExport: () => {
        render_.cancelled = true;
    },
    exportStems: async (run: StemRun) => {
        const stems = render_.stems as Stem[];
        const first = stems[0]!;
        await run.onStemPlan?.(
            stems.map((stem) => stem.id),
            { frameCount: first.length, channelCount: first.numberOfChannels }
        );
        for (const warning of render_.warnings) {
            run.onWarning?.(warning);
        }
        for (const [index, stem] of stems.entries()) {
            if (render_.cancelled) {
                throw new Error('Export cancelled');
            }
            if (render_.failed.includes(stem.id)) {
                run.onWarning?.(`Stem ${stem.id} could not be rendered.`);
                continue;
            }
            render_.rendered.push(stem.id);
            await run.onStem?.(stem.id, stem, index, stems.length);
            render_.afterStem?.();
        }
    },
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const SETTINGS_KEY = 'sourdaw:export-settings';
const FULL_SCALE_LOUD = 10 ** (5.8 / 20);
const QUIET = 10 ** (-2.1 / 20);

/** A stereo tone whose largest sample is exactly `peak`. */
function stem(id: string, frequency: number, peak: number, length = 4410, sampleRate = 44100): Stem {
    const pcm = [0, 1].map((channel) => {
        const tone = Float32Array.from({ length }, (_, frame) =>
            Math.sin((2 * Math.PI * frequency * frame) / sampleRate + channel * 0.37)
        );
        const highest = tone.reduce((top, sample) => Math.max(top, Math.abs(sample)), 0);
        return tone.map((sample) => (sample / highest) * peak);
    });
    return {
        id,
        length,
        sampleRate,
        numberOfChannels: 2,
        duration: length / sampleRate,
        pcm,
        getChannelData: (channel) => pcm[channel]!,
    };
}

function browserOutput(onWrite?: () => void) {
    const chunks: Uint8Array[] = [];
    const close = vi.fn(async () => {});
    const abort = vi.fn(async () => {});
    vi.stubGlobal(
        'showSaveFilePicker',
        vi.fn(async () => ({
            createWritable: async () => ({
                write: async (bytes: Uint8Array) => {
                    onWrite?.();
                    chunks.push(bytes.slice());
                },
                close,
                abort,
            }),
        }))
    );
    return { close, abort, entries: () => unzipSync(joinBytes(chunks)) };
}

async function decode(bytes: Uint8Array): Promise<Float32Array> {
    const path = resolve('public/wasm/daw-wasm-decoder/daw_wasm_decoder.js');
    const module: {
        initSync: (input: { module: Uint8Array }) => unknown;
        decode_audio_bytes: (input: Uint8Array) => { take_samples: () => Float32Array };
    } = await import(/* @vite-ignore */ pathToFileURL(path).href);
    module.initSync({ module: await readFile(path.replace(/\.js$/, '_bg.wasm')) });
    return module.decode_audio_bytes(bytes).take_samples();
}

function interleave(source: Stem): Float32Array {
    return Float32Array.from(
        { length: source.length * 2 },
        (_, index) => source.pcm[index % 2]![Math.floor(index / 2)]!
    );
}

const dot = (left: Float32Array, right: Float32Array) =>
    left.reduce((sum, sample, index) => sum + sample * right[index]!, 0);

/** The one level that best maps `source` onto `written`. */
const gainOf = (written: Float32Array, source: Float32Array) => dot(written, source) / dot(source, source);

/** RMS of what one overall level cannot explain between the written and source sums, relative to the sum. */
async function sumResidual(entries: Record<string, Uint8Array>, stems: readonly Stem[], extension: string) {
    const length = stems[0]!.length * 2;
    const source = new Float32Array(length);
    const written = new Float32Array(length);
    for (const item of stems) {
        const pcm = interleave(item);
        const decoded = await decode(entries[`${item.id}.${extension}`]!);
        for (let index = 0; index < length; index++) {
            source[index] = source[index]! + pcm[index]!;
            written[index] = written[index]! + decoded[index]!;
        }
    }
    const gain = gainOf(written, source);
    const error = written.map((sample, index) => sample - gain * source[index]!);
    return Math.sqrt(dot(error, error) / dot(written, written));
}

let storage: ReturnType<typeof installStemSpoolStorage>;

function start(stems: Stem[], settings: Record<string, unknown> = {}) {
    render_.stems = stems;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ formats: ['wav'], bitDepth: 24, ...settings }));
    const view = render(<ExportDialog open onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('export-mode-stems'));
    return view;
}

const exportNow = () => fireEvent.click(screen.getByTestId('export-start'));

async function finished(output: ReturnType<typeof browserOutput>) {
    await waitFor(() => expect(output.close).toHaveBeenCalled(), { timeout: 30_000 });
}

async function exported(stems: Stem[], settings?: Record<string, unknown>) {
    const output = browserOutput();
    start(stems, settings);
    exportNow();
    await finished(output);
    return output.entries();
}

const quiet = () => stem('quiet', 431, QUIET);
const loud = () => stem('loud', 733, FULL_SCALE_LOUD);

/** Ten stems over full scale by differing amounts, and one under it. */
const elevenStems = () => [
    stem('s0', 220, QUIET),
    ...Array.from({ length: 10 }, (_, index) => stem(`s${index + 1}`, 300 + index * 137, 1.1 + index * 0.0944)),
];

describe('one gain across a stem export', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        localStorage.removeItem(SETTINGS_KEY);
        storage = installStemSpoolStorage();
        useRealOggWorkerTransport();
        Element.prototype.scrollIntoView = vi.fn();
        Object.assign(render_, { failed: [], rendered: [], warnings: [], cancelled: false, afterStem: undefined });
        vi.mocked(notifyUser).mockReset();
    });

    afterEach(() => {
        localStorage.removeItem(SETTINGS_KEY);
        storage.restore();
        vi.unstubAllGlobals();
    });

    it.each([
        ['quiet first', [quiet, loud]],
        ['loud first', [loud, quiet]],
    ])('turns both 24-bit WAV stems down by the same amount, %s', async (_, makers) => {
        const stems = makers.map((make) => make());
        const entries = await exported(stems);

        for (const item of stems) {
            const gain = gainOf(await decode(entries[`${item.id}.wav`]!), interleave(item));
            expect(gain, item.id).toBeCloseTo(1 / FULL_SCALE_LOUD, 4);
        }
        expect(await sumResidual(entries, stems, 'wav')).toBeLessThan(1e-5);
        expect(
            screen.getByText(
                "All 2 files were turned down by 5.8 dB so their peaks don't clip. Their balance is unchanged."
            )
        ).toBeInTheDocument();
        expect(storage.files()).toEqual([]);
    });

    // Vorbis' own coding error leaves about 0.028 with one gain; a gain per file leaves about 0.19 in either.
    it.each([
        ['wav', 2e-4],
        ['ogg', 5e-2],
    ])(
        'keeps the balance of eleven stems in 16-bit delivery, decoded from %s',
        async (extension, limit) => {
            const stems = elevenStems();
            const entries = await exported(stems, { formats: ['wav', 'ogg'], bitDepth: 16 });

            expect(await sumResidual(entries, stems, extension)).toBeLessThan(limit);
        },
        60_000
    );

    it('leaves a 32-bit float WAV untouched and gives the Vorbis files of the same target one gain', async () => {
        const stems = [quiet(), loud()];
        const entries = await exported(stems, { formats: ['wav', 'ogg'], bitDepth: 32 });

        for (const item of stems) {
            expect(await decode(entries[`${item.id}.wav`]!)).toEqual(interleave(item));
            const gain = gainOf(await decode(entries[`${item.id}.ogg`]!), interleave(item));
            expect(gain, item.id).toBeCloseTo(1 / FULL_SCALE_LOUD, 2);
        }
        expect(
            screen.getByText(
                "2 files were turned down by 5.8 dB so their peaks don't clip. Their balance is unchanged."
            )
        ).toBeInTheDocument();
    });

    it('gives the target whose rate peaks lower the same gain as the other', async () => {
        const stems = [stem('quiet', 431, QUIET, 4800, 48000), stem('loud', 15_100, FULL_SCALE_LOUD, 4800, 48000)];
        const output = browserOutput();
        start(stems);
        fireEvent.click(screen.getByRole('checkbox', { name: 'Export Game Audio PCM' }));
        fireEvent.click(screen.getByRole('checkbox', { name: 'Export Apple Music stereo master' }));
        fireEvent.click(screen.getByRole('radio', { name: /^As mixed$/ }));
        fireEvent.click(screen.getByRole('radio', { name: '44.1k' }));
        exportNow();
        await finished(output);
        const entries = output.entries();

        // The quiet stem has no peak of its own to scale by, so its level shows the gain each target used.
        const native = gainOf(await decode(entries['quiet__game-audio-pcm.wav']!), interleave(stems[0]!));
        const loudNative = gainOf(await decode(entries['loud__game-audio-pcm.wav']!), interleave(stems[1]!));
        expect(native).toBeCloseTo(loudNative, 4);
        const converted = await decode(entries['quiet__apple-music-stereo-master.wav']!);
        const peakOf = (pcm: Float32Array) => pcm.reduce((top, sample) => Math.max(top, Math.abs(sample)), 0);
        const rms = (pcm: Float32Array) => Math.sqrt(dot(pcm, pcm) / pcm.length);
        expect(rms(converted) / (QUIET / Math.SQRT2)).toBeCloseTo(native, 2);
        expect(peakOf(converted)).toBeLessThan(1);
    });

    it('leaves stems under full scale at their level and says nothing', async () => {
        const stems = [quiet(), stem('other', 733, 0.9)];
        const entries = await exported(stems);

        for (const item of stems) {
            expect(gainOf(await decode(entries[`${item.id}.wav`]!), interleave(item))).toBeCloseTo(1, 4);
        }
        expect(screen.queryByText(/turned down/)).not.toBeInTheDocument();
        expect(storage.files()).toEqual([]);
    });

    it.each([24, 32])(
        'turns loudness-normalised %i-bit WAV stems by one mix-derived gain so they sum to -14 LUFS',
        async (bitDepth) => {
            const stems = [stem('quiet', 431, 0.03, 44_100), stem('loud', 733, 0.12, 44_100)];
            const entries = await exported(stems, {
                bitDepth,
                normalization: 'r128',
                targetLufs: -14,
                dither: 'none',
            });

            const quietDecoded = await decode(entries['quiet.wav']!);
            const loudDecoded = await decode(entries['loud.wav']!);
            expect(gainOf(quietDecoded, interleave(stems[0]!))).toBeCloseTo(
                gainOf(loudDecoded, interleave(stems[1]!)),
                4
            );
            expect(await sumResidual(entries, stems, 'wav')).toBeLessThan(1e-5);

            const summed = [0, 1].map((channel) =>
                Float32Array.from(
                    { length: 44_100 },
                    (_, frame) => quietDecoded[frame * 2 + channel]! + loudDecoded[frame * 2 + channel]!
                )
            );
            const lufs = measureIntegratedLoudness({ channels: summed, length: 44_100, sampleRate: 44_100 });
            expect(lufs).not.toBeNull();
            expect(Math.abs(lufs! - -14)).toBeLessThan(0.2);
            expect(storage.files()).toEqual([]);
            expect(notifyUser).not.toHaveBeenCalledWith(expect.any(String), 'warning');
        }
    );

    it('gives each loudness-normalised target its own mix-derived gain while keeping stem balance', async () => {
        const stems = [stem('quiet', 431, 0.03, 48_000, 48_000), stem('loud', 733, 0.12, 48_000, 48_000)];
        const output = browserOutput();
        start(stems, { sampleRate: 48_000, dither: 'none' });
        fireEvent.click(screen.getByRole('checkbox', { name: 'Export YouTube audio master for video' }));
        fireEvent.click(screen.getByRole('checkbox', { name: 'Export Apple Music stereo master' }));
        exportNow();
        await finished(output);
        const entries = output.entries();

        const ytQuiet = await decode(entries['quiet__youtube-audio-master.wav']!);
        const ytLoud = await decode(entries['loud__youtube-audio-master.wav']!);
        const amQuiet = await decode(entries['quiet__apple-music-stereo-master.wav']!);
        const amLoud = await decode(entries['loud__apple-music-stereo-master.wav']!);

        const ytGain = gainOf(ytQuiet, interleave(stems[0]!));
        const amGain = gainOf(amQuiet, interleave(stems[0]!));
        expect(ytGain).toBeCloseTo(gainOf(ytLoud, interleave(stems[1]!)), 4);
        expect(amGain).toBeCloseTo(gainOf(amLoud, interleave(stems[1]!)), 4);
        expect(20 * Math.log10(ytGain / amGain)).toBeCloseTo(2, 1);

        const sumChannelPair = (a: Float32Array, b: Float32Array) =>
            [0, 1].map((channel) =>
                Float32Array.from({ length: 48_000 }, (_, frame) => a[frame * 2 + channel]! + b[frame * 2 + channel]!)
            );
        expect(
            measureIntegratedLoudness({ channels: sumChannelPair(ytQuiet, ytLoud), length: 48_000, sampleRate: 48_000 })
        ).toBeCloseTo(-14, 1);
        expect(
            measureIntegratedLoudness({ channels: sumChannelPair(amQuiet, amLoud), length: 48_000, sampleRate: 48_000 })
        ).toBeCloseTo(-16, 1);
    });

    it('warns once per ceiling-limited target and preserves stem balance without clipping', async () => {
        const quietBed = stem('quiet', 431, 0.02, 44_100);
        const loudBurst = stem('loud', 733, 0.05, 44_100);
        loudBurst.pcm[0]![10_000] = 0.25;
        loudBurst.pcm[1]![10_000] = 0.25;
        const stems = [quietBed, loudBurst];
        const entries = await exported(stems, {
            normalization: 'r128',
            targetLufs: -14,
            ceilingDbTp: -10,
            dither: 'none',
        });

        const quietDecoded = await decode(entries['quiet.wav']!);
        const loudDecoded = await decode(entries['loud.wav']!);
        expect(gainOf(quietDecoded, interleave(quietBed))).toBeCloseTo(gainOf(loudDecoded, interleave(loudBurst)), 4);
        expect(await sumResidual(entries, stems, 'wav')).toBeLessThan(1e-5);

        const warnings = vi
            .mocked(notifyUser)
            .mock.calls.filter(([, level]) => level === 'warning')
            .map(([message]) => message);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toBe(
            'Custom — the stem set needed more gain than the −10.0 dBTP ceiling allows, so all stems were normalized together below −14 LUFS to keep their balance without clipping.'
        );
    });

    it('warns once per stem-peak-limited target and scales cancelling stems together without clipping', async () => {
        const frames = 44_100;
        const rate = 44_100;
        const makeCustomStem = (id: string, fn: (frame: number, channel: number) => number): Stem => {
            const pcm = [0, 1].map((channel) =>
                Float32Array.from({ length: frames }, (_, frame) => fn(frame, channel))
            );
            return {
                id,
                length: frames,
                sampleRate: rate,
                numberOfChannels: 2,
                duration: frames / rate,
                pcm,
                getChannelData: (channel) => pcm[channel]!,
            };
        };
        const stemA = makeCustomStem(
            'stem-a',
            (frame, channel) =>
                0.8 * Math.sin((2 * Math.PI * 500 * frame) / rate + channel * 0.2) +
                0.05 * Math.sin((2 * Math.PI * 733 * frame) / rate + channel * 0.2)
        );
        const stemB = makeCustomStem(
            'stem-b',
            (frame, channel) => -0.8 * Math.sin((2 * Math.PI * 500 * frame) / rate + channel * 0.2)
        );
        const entries = await exported([stemA, stemB], {
            normalization: 'r128',
            targetLufs: -14,
            ceilingDbTp: -1,
            dither: 'none',
        });

        const decodedA = await decode(entries['stem-a.wav']!);
        const decodedB = await decode(entries['stem-b.wav']!);
        const peakOf = (pcm: Float32Array) => pcm.reduce((top, sample) => Math.max(top, Math.abs(sample)), 0);
        expect(peakOf(decodedA)).toBeLessThanOrEqual(1);
        expect(peakOf(decodedB)).toBeLessThanOrEqual(1);
        expect(gainOf(decodedA, interleave(stemA))).toBeCloseTo(gainOf(decodedB, interleave(stemB)), 4);
        expect(await sumResidual(entries, [stemA, stemB], 'wav')).toBeLessThan(1e-5);

        const warnings = vi
            .mocked(notifyUser)
            .mock.calls.filter(([, level]) => level === 'warning')
            .map(([message]) => message);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toBe(
            'Custom — a stem peaked above full scale at −14 LUFS, so all stems were turned down together below −14 LUFS to keep their balance without clipping.'
        );
    });

    it('describes mix-based loudness and stem-balance limits when exporting stems', () => {
        start([quiet(), loud()], { normalization: 'r128', targetLufs: -14 });
        const help = document.getElementById('export-loudness-help');
        expect(help).toHaveTextContent(
            "Measures the mix's programme loudness and inter-sample peaks, then applies one gain to all stems to reach −14 LUFS without exceeding −1.0 dBTP. If the ceiling or a stem's peak limits that gain, the whole set ends up quieter than −14 LUFS so their balance stays unchanged."
        );
    });

    it('does not spool stems whose only files are 32-bit float WAV', async () => {
        await exported([quiet(), loud()], { bitDepth: 32 });

        expect(storage.created).toEqual([]);
    });

    it('exports the other stems and removes the spool when one stem fails to render', async () => {
        render_.failed = ['quiet'];
        const entries = await exported([quiet(), loud()]);

        expect(Object.keys(entries)).toEqual(['loud.wav']);
        expect(storage.created).toHaveLength(1);
        expect(storage.files()).toEqual([]);
    });

    it.each(['rendering', 'encoding'])(
        'removes the spool and commits nothing when cancelled while %s',
        async (phase) => {
            let cancelled = false;
            const cancel = () => {
                if (!cancelled) {
                    cancelled = true;
                    fireEvent.click(screen.getByRole('button', { name: 'Cancel export' }));
                }
            };
            // A click is a task of its own, so it never lands inside the encoder call that issued the write.
            const output = browserOutput(phase === 'encoding' ? () => queueMicrotask(cancel) : undefined);
            if (phase === 'rendering') {
                render_.afterStem = cancel;
            }
            start([quiet(), loud()]);
            exportNow();

            expect(await screen.findAllByText('Export cancelled.', {}, { timeout: 30_000 })).not.toHaveLength(0);
            await waitFor(() => expect(output.abort).toHaveBeenCalled());
            await waitFor(() => expect(storage.files()).toEqual([]));
            expect(cancelled).toBe(true);
            expect(storage.created.length).toBeGreaterThan(0);
            expect(render_.rendered).toHaveLength(phase === 'rendering' ? 1 : 2);
            expect(output.close).not.toHaveBeenCalled();
        }
    );

    /** Each time the toast claims completion with warnings, how many stems were still waiting on disk. */
    function watchCompletionToast(): number[] {
        const waiting: number[] = [];
        vi.mocked(notifyUser).mockImplementation((message) => {
            if (message.startsWith('Export completed with 2 warnings')) {
                waiting.push(storage.files().length);
            }
        });
        return waiting;
    }

    it('reports completion with warnings once, after the held files were written', async () => {
        render_.warnings = ['first warning', 'second warning'];
        const waiting = watchCompletionToast();

        await exported([quiet(), loud()]);

        expect(waiting).toEqual([0]);
    });

    it.each([
        ['fails', 'Export failed.'],
        ['is cancelled', 'Export cancelled.'],
    ])('claims no completion when writing the held stems %s', async (outcome, status) => {
        render_.warnings = ['first warning', 'second warning'];
        const waiting = watchCompletionToast();
        const cancel = () => {
            const button = screen.queryByRole('button', { name: 'Cancel export' });
            if (button) {
                fireEvent.click(button);
            }
        };
        const output = browserOutput(() => {
            if (outcome === 'fails') {
                throw new Error('The disk is full.');
            }
            queueMicrotask(cancel);
        });
        start([quiet(), loud()]);
        exportNow();

        expect(await screen.findAllByText(status, {}, { timeout: 30_000 })).not.toHaveLength(0);
        await waitFor(() => expect(output.abort).toHaveBeenCalled());
        expect(render_.rendered).toHaveLength(2);
        expect(waiting).toEqual([]);
    });

    it('refuses before the first stem renders when temporary storage cannot be opened', async () => {
        storage.controls.refuseDirectory = true;
        const output = browserOutput();
        start([quiet(), loud()]);
        exportNow();

        expect(await screen.findAllByText(/temporary space.*could not be used/i)).not.toHaveLength(0);
        expect(screen.queryAllByText(/free some disk space/i)).toEqual([]);
        expect(render_.rendered).toEqual([]);
        expect(output.close).not.toHaveBeenCalled();
    });

    it('says temporary space is needed when storage fills up, and commits nothing', async () => {
        storage.controls.refuseWrites = true;
        const output = browserOutput();
        start([quiet(), loud()]);
        exportNow();

        expect(await screen.findAllByText(/temporary space.*free some disk space/i)).not.toHaveLength(0);
        await waitFor(() => expect(output.abort).toHaveBeenCalled());
        expect(output.close).not.toHaveBeenCalled();
        expect(storage.files()).toEqual([]);
    });

    it('succeeds when a temporary file cannot be removed after its stem was written', async () => {
        const output = browserOutput(() => {
            storage.controls.stuck = storage.files();
        });
        // The platform lets go once the archive is closed, so only the disposal that follows can remove it.
        output.close.mockImplementation(async () => {
            storage.controls.stuck = [];
        });
        start([quiet(), loud()]);
        exportNow();

        await finished(output);
        expect(Object.values(output.entries()).map((bytes) => bytes.length)).toEqual([26_504, 26_504]);
        await waitFor(() => expect(storage.files()).toEqual([]));
    });

    it('refuses before the first stem renders when the free space is too small', async () => {
        storage.controls.estimate = async () => ({ quota: 100_000, usage: 50_000 });
        const output = browserOutput();
        start([quiet(), loud()]);
        exportNow();

        // 4410 frames x 2 channels x 4 bytes x 2 stems.
        expect(await screen.findAllByText(/needs 71 kB.*50 kB/i)).not.toHaveLength(0);
        expect(render_.rendered).toEqual([]);
        expect(output.close).not.toHaveBeenCalled();
    });

    it('goes on when the browser cannot estimate free space', async () => {
        storage.controls.estimate = undefined;
        await exported([quiet(), loud()]);

        expect(storage.created).toHaveLength(2);
        expect(storage.files()).toEqual([]);
    });

    it('goes on when estimating free space fails', async () => {
        storage.controls.estimate = async () => {
            throw new DOMException('No estimate here.', 'SecurityError');
        };
        await exported([quiet(), loud()]);

        expect(storage.created).toHaveLength(2);
        expect(storage.files()).toEqual([]);
    });

    it('says temporary space is needed when the held stems are gone at writing, and commits nothing', async () => {
        render_.afterStem = () => {
            if (render_.rendered.length === 2) {
                storage.clear();
            }
        };
        const output = browserOutput();
        start([quiet(), loud()]);
        exportNow();

        const message = /temporary space.*could not be used/i;
        expect(await screen.findAllByText(message, {}, { timeout: 30_000 })).not.toHaveLength(0);
        await waitFor(() => expect(output.abort).toHaveBeenCalled());
        expect(output.close).not.toHaveBeenCalled();
    });

    it('removes a leftover spool nobody holds and keeps one another export still holds', async () => {
        const abandoned = 'stem-spool-00000000-0000-4000-8000-000000000001-0.pcm';
        const live = 'stem-spool-00000000-0000-4000-8000-000000000002-0.pcm';
        await storage.seed(abandoned);
        await storage.seed(live);
        const released = Promise.withResolvers<void>();
        const held = storage.locks.locks.request(
            'sourdaw-stem-spool:00000000-0000-4000-8000-000000000002',
            () => released.promise
        );

        await exported([quiet(), loud()]);

        expect(storage.files()).toEqual([live]);
        released.resolve();
        await held;
    });
});
