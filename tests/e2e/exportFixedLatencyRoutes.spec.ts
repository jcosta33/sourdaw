import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';
import { readWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const SAMPLE_RATE = 48_000;
const MARKER_FRAMES = [9_600, 16_800];
const DRY_STAGGER = 37;
const SENTINEL_START = 28_800;
const SENTINEL_END = 33_600;
const WET_MARKERS = [
    [0.03, -0.012, 0.007],
    [-0.024, 0.009, -0.004],
];
const DRY_MARKERS = [
    [-0.04, 0.017, -0.006],
    [0.032, -0.011, 0.005],
];
const SENTINEL_LEVEL = 0.8;

type Fixture = { wetId: string; dryId: string; deviceId: string };

async function prepareRoutes(page: Page): Promise<Fixture> {
    const fixture = await page.evaluate(
        async ({ entry, rate, markerFrames, stagger, wetMarkers, dryMarkers, sentinelStart, sentinelEnd, level }) => {
            const { arrangement, audio, command, crdt, transport }: typeof import('./persistedHydrationEntry') =
                await import(entry);
            await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
            await command.executeAppAction({ type: 'setMasterGain', payload: { gain: 1 } });
            const wetId = crypto.randomUUID();
            const dryId = crypto.randomUUID();
            const deviceId = crypto.randomUUID();
            const bufferIds: string[] = [];

            for (const route of [
                { id: wetId, name: 'Limited left', channel: 0, stagger: 0, markers: wetMarkers, sign: 1 },
                { id: dryId, name: 'Dry right', channel: 1, stagger, markers: dryMarkers, sign: -1 },
            ]) {
                await command.executeAppAction({
                    type: 'addTrack',
                    payload: { id: route.id, name: route.name, kind: 'audio' },
                });
                const buffer = new AudioBuffer({ numberOfChannels: 2, length: rate, sampleRate: rate });
                const samples = buffer.getChannelData(route.channel);
                for (const [index, marker] of route.markers.entries()) {
                    samples.set(marker, markerFrames[index] + route.stagger);
                }
                for (let frame = sentinelStart; frame < sentinelEnd; frame += 1) {
                    samples[frame + route.stagger] = route.sign * level;
                }
                const audioBufferId = audio.cacheAudioBuffer({ buffer });
                bufferIds.push(audioBufferId);
                await command.executeAppAction({
                    type: 'addClip',
                    payload: {
                        trackId: route.id,
                        name: route.name,
                        startBeat: 0,
                        endBeat: 2,
                        type: 'audio',
                        audioBufferId,
                    },
                });
                const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.id === route.id);
                if (!track) {
                    throw new Error('Audio route was not committed');
                }
                await command.executeAppAction({
                    type: 'setTrackGain',
                    payload: { trackId: route.id, gain: 1, expectedGain: track.gain },
                });
            }
            if (bufferIds[0] === bufferIds[1]) {
                throw new Error('Parallel routes must reference distinct source buffers');
            }
            await command.executeAppAction({
                type: 'addDevice',
                payload: { trackId: wetId, deviceId, deviceType: 'faust-brick-wall-limiter' },
            });
            for (const [paramId, value] of Object.entries({ ceiling: -12, release: 1, lookahead: 10 })) {
                await command.executeAppAction({
                    type: 'setDeviceParameter',
                    payload: { deviceId, paramId, value, automationRecordingPolicy: 'suppressed' },
                });
            }
            crdt.settlePendingProjectWritesAndCaptureRevision();
            if (transport.transportStore.value?.masterGain !== 100) {
                throw new Error('Expected unity master gain');
            }
            return { wetId, dryId, deviceId };
        },
        {
            entry: ENTRY,
            rate: SAMPLE_RATE,
            markerFrames: MARKER_FRAMES,
            stagger: DRY_STAGGER,
            wetMarkers: WET_MARKERS,
            dryMarkers: DRY_MARKERS,
            sentinelStart: SENTINEL_START,
            sentinelEnd: SENTINEL_END,
            level: SENTINEL_LEVEL,
        }
    );

    await page.getByTestId('transport-play').click();
    try {
        await expect
            .poll(
                () =>
                    page.evaluate(
                        async ({ entry, wetId, dryId, deviceId }) => {
                            const { arrangement, audio }: typeof import('./persistedHydrationEntry') = await import(
                                entry
                            );
                            const tracks = arrangement.trackStore.value?.tracks ?? [];
                            const master = tracks.find((track) => track.kind === 'master');
                            return {
                                mounted: audio
                                    .getTrackStrip(wetId)
                                    ?.deviceNodes.some((node) => node.deviceId === deviceId),
                                wetLatency: audio.getTrackLatency(wetId).deviceLatencyMs,
                                dryLatency: audio.getTrackLatency(dryId).deviceLatencyMs,
                                routes: [wetId, dryId].map((id) => {
                                    const track = tracks.find((candidate) => candidate.id === id);
                                    const clip = track?.clips[0];
                                    return {
                                        gain: track?.gain,
                                        pan: track?.pan,
                                        muted: track?.muted,
                                        toMaster: !!master && track?.outputId === master.id,
                                        sends: track?.sends.length,
                                        clips: track?.clips.length,
                                        start: clip?.startBeat,
                                        end: clip?.endBeat,
                                        devices: track?.devices.map((device) => ({
                                            id: device.id,
                                            type: device.type,
                                            bypassed: device.bypassed,
                                            parameters: device.parameterValues,
                                        })),
                                    };
                                }),
                            };
                        },
                        { entry: ENTRY, ...fixture }
                    ),
                { timeout: 60_000 }
            )
            .toMatchObject({
                mounted: true,
                wetLatency: 10,
                dryLatency: 0,
                routes: [
                    {
                        gain: 1,
                        pan: 0,
                        muted: false,
                        toMaster: true,
                        sends: 0,
                        clips: 1,
                        start: 0,
                        end: 2,
                        devices: [
                            {
                                id: fixture.deviceId,
                                type: 'faust-brick-wall-limiter',
                                bypassed: false,
                                parameters: { ceiling: -12, release: 1, lookahead: 10 },
                            },
                        ],
                    },
                    {
                        gain: 1,
                        pan: 0,
                        muted: false,
                        toMaster: true,
                        sends: 0,
                        clips: 1,
                        start: 0,
                        end: 2,
                        devices: [],
                    },
                ],
            });
    } finally {
        await page.getByTestId('transport-play').click();
    }
    await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Play');
    await page.keyboard.press('Home');
    return fixture;
}

async function exportWav(page: Page, path: string) {
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        for (const name of ['MP3 Lossy crust', /FLAC/i, /Ogg Vorbis/i, /Opus/i]) {
            await expect(dialog.getByRole('checkbox', { name, exact: true })).toHaveAttribute('aria-checked', 'false');
        }
        await dialog.getByRole('radio', { name: 'Whole project', exact: true }).check();
        await dialog.getByLabel('Output channels', { exact: true }).selectOption('2');
        await dialog.getByRole('button', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('button', { name: '32-bit', exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
        await dialog.getByLabel('Auto-detect', { exact: true }).setChecked(false);
        await dialog.getByLabel('Tail seconds', { exact: true }).fill('0');
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();
        const complete = dialog.getByText(/Export complete/);
        const failed = dialog.getByText(/Export failed/);
        await expect
            .poll(async () => (await complete.isVisible()) || (await failed.isVisible()), { timeout: 300_000 })
            .toBe(true);
        await expect(failed).toBeHidden();
        await expect(complete).toBeVisible();
        await capture.waitForClose();
        capture.assertHealthy();
        expect(capture.pickerCount()).toBe(1);
        expect(capture.writableCount()).toBe(1);
        expect(capture.closeCount()).toBe(1);
        expect(capture.abortCount()).toBe(0);
        expect(capture.bytesWritten()).toBeGreaterThan(0);
        await expect(dialog).toBeHidden({ timeout: 10_000 });
    } finally {
        await capture.dispose();
    }

    const bytes = await readFile(path);
    expect(bytes.toString('ascii', 12, 16)).toBe('fmt ');
    expect(bytes.readUInt16LE(20)).toBe(3);
    expect(bytes.readUInt16LE(34)).toBe(32);
    const wav = readWav(bytes);
    expect(wav.sampleRate).toBe(SAMPLE_RATE);
    expect(wav.channels).toHaveLength(2);
    expect(wav.length).toBe(SAMPLE_RATE);
    for (const channel of wav.channels) {
        expect(channel.every(Number.isFinite)).toBe(true);
    }
    return wav;
}

function peakFrame(samples: Float32Array, expected: number): number {
    let peak = expected - 960;
    for (let frame = peak + 1; frame <= expected + 960; frame += 1) {
        if (Math.abs(samples[frame]) > Math.abs(samples[peak])) {
            peak = frame;
        }
    }
    expect(Math.abs(samples[peak]), 'route marker must be audible').toBeGreaterThan(0.005);
    return peak;
}

function expectMarker(samples: Float32Array, signature: number[], peak: number): void {
    const scale = samples[peak] / signature[0];
    expect(scale, 'route retains marker polarity and gain').toBeGreaterThan(0.1);
    for (const [offset, sample] of signature.entries()) {
        expect(Math.abs(samples[peak + offset] / scale - sample), 'signed marker shape').toBeLessThan(0.00001);
    }
}

function sentinelMean(samples: Float32Array, stagger: number): number {
    let sum = 0;
    const start = SENTINEL_START + stagger + 960;
    const end = SENTINEL_END + stagger - 960;
    for (let frame = start; frame < end; frame += 1) {
        sum += samples[frame];
    }
    return sum / (end - start);
}

test('fixed-latency limiter and dry routes retain their frame stagger in delivered stereo WAV', async ({
    page,
}, testInfo) => {
    test.setTimeout(480_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    const fixture = await prepareRoutes(page);
    const wav = await exportWav(page, testInfo.outputPath('fixed-latency-routes.wav'));
    const [wet, dry] = wav.channels;
    const positions = MARKER_FRAMES.map((frame) => ({
        wet: peakFrame(wet, frame),
        dry: peakFrame(dry, frame + DRY_STAGGER),
    }));

    for (const [index, position] of positions.entries()) {
        const staggerError = Math.abs(position.dry - position.wet - DRY_STAGGER);
        const wetFrameError = Math.abs(position.wet - MARKER_FRAMES[index]);
        const dryFrameError = Math.abs(position.dry - MARKER_FRAMES[index] - DRY_STAGGER);
        expect(staggerError, 'cross-route frame alignment').toBeLessThanOrEqual(2);
        expect(wetFrameError, 'wet timeline frame').toBeLessThanOrEqual(2);
        expect(dryFrameError, 'dry timeline frame').toBeLessThanOrEqual(2);
        expectMarker(wet, WET_MARKERS[index], position.wet);
        expectMarker(dry, DRY_MARKERS[index], position.dry);
    }
    const wetScale = wet[positions[0].wet] / WET_MARKERS[0][0];
    const dryScale = dry[positions[0].dry] / DRY_MARKERS[0][0];
    const wetSentinel = sentinelMean(wet, 0) / wetScale;
    const drySentinel = sentinelMean(dry, DRY_STAGGER) / dryScale;
    expect(wetSentinel, 'active limiter preserves positive signal').toBeGreaterThan(0.1);
    expect(wetSentinel, 'active limiter attenuates the sentinel').toBeLessThanOrEqual(10 ** (-12 / 20) + 0.001);
    const drySentinelError = Math.abs(drySentinel + SENTINEL_LEVEL);
    expect(drySentinelError, 'dry sentinel remains negative and unattenuated').toBeLessThan(0.001);
    await testInfo.attach('fixed-latency-route-pcm', {
        contentType: 'application/json',
        body: JSON.stringify({
            fixture,
            sampleRate: wav.sampleRate,
            frames: wav.length,
            positions,
            wetScale,
            dryScale,
            wetSentinel,
            drySentinel,
        }),
    });
});
