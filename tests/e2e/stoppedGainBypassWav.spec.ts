import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';
import { readWav, writeWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, open_timeline_clips, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const SAMPLE_RATE = 48_000;
const DURATION = 1;
const SUBJECT = { frequency: 1_000, levels: [0.14, 0.09] };
const REFERENCE = { frequency: 3_000, levels: [0.1, 0.16] };
const GAIN_DB = -18;
const GAIN = 10 ** (GAIN_DB / 20);

declare global {
    var stoppedGainWavWitness:
        | {
              initialPosition: number;
              everPlaying: boolean;
              everRecording: boolean;
              moved: boolean;
              unsubscribe: () => void;
          }
        | undefined;
}

function toneWav(tone: typeof SUBJECT): Buffer {
    const channels = tone.levels.map((level) => {
        const samples = new Float32Array(SAMPLE_RATE * DURATION);
        for (let frame = 0; frame < samples.length; frame += 1) {
            samples[frame] = level * Math.sin((2 * Math.PI * tone.frequency * frame) / SAMPLE_RATE);
        }
        return samples;
    });
    return Buffer.from(writeWav({ sampleRate: SAMPLE_RATE, channels, format: 'float32' }));
}

async function importTrack(page: Page, index: number, name: string, tone: typeof SUBJECT): Promise<void> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+k`);
    await page.getByTestId('command-palette-input').fill('Add Audio Track');
    const add = page.getByRole('option').and(page.locator('#command-palette-option-add-audio-track'));
    await expect(add).toBeVisible();
    await add.click();

    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(index);
    const track = tracks.getByRole('row').filter({ has: page.getByText(`Audio ${index}`, { exact: true }) });
    await expect(track).toHaveCount(1);
    await track.getByText(`Audio ${index}`, { exact: true }).click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    const fileChooser = await chooser;
    await fileChooser.setFiles({ name: `${name}.wav`, mimeType: 'audio/wav', buffer: toneWav(tone) });

    await open_timeline_clips(page);
    const clips = page.getByRole('listbox', { name: 'Timeline clips' });
    await expect(clips.getByRole('option')).toHaveCount(index);
    await expect(
        clips.getByRole('option', {
            name: `${name}, Audio ${index}, audio clip, start beat 0, end beat 2`,
            exact: true,
        })
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(clips).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(0);

    await expect
        .poll(() =>
            page.evaluate(
                async ({ entry, trackName, clipName, duration }) => {
                    const { arrangement, audio }: typeof import('./persistedHydrationEntry') = await import(entry);
                    const track = arrangement.trackStore.value?.tracks.find(
                        (candidate) => candidate.name === trackName
                    );
                    const clip = track?.clips.find((candidate) => candidate.name === clipName);
                    if (!clip?.audioBufferId) {
                        return { clips: track?.clips.length, startBeat: clip?.startBeat, ready: false };
                    }

                    const buffer = audio.getCachedAudioBuffer({ bufferId: clip.audioBufferId });
                    return {
                        clips: track?.clips.length,
                        startBeat: clip.startBeat,
                        ready:
                            !!buffer &&
                            buffer.numberOfChannels === 2 &&
                            buffer.length === Math.round(buffer.sampleRate * duration),
                    };
                },
                { entry: ENTRY, trackName: `Audio ${index}`, clipName: name, duration: DURATION }
            )
        )
        .toEqual({ clips: 1, startBeat: 0, ready: true });
}

async function readFixture(page: Page) {
    return page.evaluate(async (entry) => {
        const { arrangement, transport }: typeof import('./persistedHydrationEntry') = await import(entry);
        const tracks = arrangement.trackStore.value?.tracks ?? [];
        const master = tracks.find((track) => track.kind === 'master');
        return {
            selected: arrangement.trackStore.value?.selectedTrackId,
            playing: transport.transportStore.value?.isPlaying,
            looping: transport.transportStore.value?.isLooping,
            tracks: ['Audio 1', 'Audio 2'].map((name) => {
                const track = tracks.find((candidate) => candidate.name === name);
                if (!track) {
                    return null;
                }
                return {
                    id: track.id,
                    name,
                    gain: track.gain,
                    pan: track.pan,
                    muted: track.muted,
                    toMaster: track.outputId === master?.id,
                    devices: track.devices.map((device) => ({
                        id: device.id,
                        type: device.type,
                        bypassed: device.bypassed,
                        gain: device.parameterValues['gain-level'],
                    })),
                };
            }),
        };
    }, ENTRY);
}

async function prepareGain(page: Page): Promise<string> {
    const toggle = page.getByTestId('toggle-inspector');
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') {
        await toggle.click();
    }
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await expect(inspector).toBeVisible();
    const subject = page
        .getByRole('grid', { name: /Track list/i })
        .first()
        .getByRole('row')
        .filter({ has: page.getByText('Audio 1', { exact: true }) });
    await subject.getByText('Audio 1', { exact: true }).click();
    await expect
        .poll(async () => {
            const fixture = await readFixture(page);
            return fixture.selected === fixture.tracks[0]?.id;
        })
        .toBe(true);
    await inspector.getByTestId('add-device-button').click();
    await page.getByRole('menuitem', { name: 'Gain', exact: true }).click();
    await expect(inspector.getByRole('button', { name: 'Bypass Gain', exact: true })).toBeVisible();

    await expect
        .poll(async () => (await readFixture(page)).tracks[0]?.devices.map((device) => device.type))
        .toEqual(['builtin-gain']);
    const deviceId = (await readFixture(page)).tracks[0]?.devices[0]?.id;
    if (!deviceId) {
        throw new Error('Committed Gain device is missing');
    }
    await inspector.getByTestId(`device-card-${deviceId}`).click();
    const gain = inspector.getByRole('slider', { name: 'Gain', exact: true });
    await gain.dblclick();
    await gain.getByRole('textbox').fill('50');
    await gain.getByRole('textbox').press('Enter');
    await expect(gain).toHaveAttribute('aria-valuenow', '50');
    await expect.poll(async () => (await readFixture(page)).tracks[0]?.devices[0]?.gain).toBe(GAIN_DB);
    await inspector.getByRole('button', { name: 'Back to track', exact: true }).click();
    await expect(inspector.getByTestId(`device-bypass-${deviceId}`)).toHaveAttribute('aria-pressed', 'false');

    const fixture = await readFixture(page);
    const [wet, dry] = fixture.tracks;
    expect(wet).toBeDefined();
    expect(dry).toBeDefined();
    expect(wet?.gain).toBeGreaterThan(0);
    expect(wet?.gain).toBe(dry?.gain);
    expect(wet?.devices[0]).toMatchObject({ type: 'builtin-gain', bypassed: false, gain: GAIN_DB });
    for (const track of fixture.tracks) {
        expect(track).toMatchObject({ pan: 0, muted: false, toMaster: true });
    }
    expect(dry?.devices).toEqual([]);
    expect(fixture.playing).toBe(false);
    expect(fixture.looping).toBe(false);
    return deviceId;
}

async function exportWav(page: Page, path: string): Promise<ReturnType<typeof readWav>> {
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        await expect(dialog.getByRole('checkbox', { name: 'MP3 Lossy crust', exact: true })).toHaveAttribute(
            'aria-checked',
            'false'
        );
        await expect(dialog.getByRole('checkbox', { name: /FLAC/i })).toHaveAttribute('aria-checked', 'false');
        await expect(dialog.getByRole('checkbox', { name: /Ogg Vorbis/i })).toHaveAttribute('aria-checked', 'false');
        await expect(dialog.getByRole('checkbox', { name: /Opus/i })).toHaveAttribute('aria-checked', 'false');
        await dialog.getByRole('radio', { name: 'Whole project', exact: true }).check();
        await dialog.getByLabel('Output channels', { exact: true }).selectOption('2');
        await dialog.getByRole('button', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('button', { name: '32-bit', exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
        await dialog.getByLabel('Auto-detect', { exact: true }).setChecked(false);
        await dialog.getByLabel('Tail seconds', { exact: true }).fill('0');
        await expect(dialog.getByLabel('Tail seconds', { exact: true })).toHaveValue('0');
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
    expect(bytes.toString('ascii', 12, 16), 'leading WAV format chunk').toBe('fmt ');
    expect(bytes.readUInt16LE(20), 'WAV IEEE float format').toBe(3);
    expect(bytes.readUInt16LE(34), 'WAV bits per sample').toBe(32);
    const wav = readWav(bytes);
    expect(wav.sampleRate).toBe(SAMPLE_RATE);
    expect(wav.channels).toHaveLength(2);
    expect(wav.length).toBe(SAMPLE_RATE * DURATION);
    for (const channel of wav.channels) {
        expect(channel.every(Number.isFinite), 'delivered samples are finite').toBe(true);
    }
    return wav;
}

function amplitude(samples: Float32Array, sampleRate: number, frequency: number): number {
    // The central 0.8 seconds has whole cycles at every measured bin and excludes clip-edge fades.
    const start = sampleRate / 10;
    const end = (sampleRate * 9) / 10;
    let sine = 0;
    let cosine = 0;
    for (let frame = start; frame < end; frame += 1) {
        const phase = (2 * Math.PI * frequency * frame) / sampleRate;
        sine += samples[frame] * Math.sin(phase);
        cosine += samples[frame] * Math.cos(phase);
    }
    return (2 * Math.hypot(sine, cosine)) / (end - start);
}

function stereoBins(wav: ReturnType<typeof readWav>) {
    return wav.channels.map((channel) => ({
        subject: amplitude(channel, wav.sampleRate, SUBJECT.frequency),
        reference: amplitude(channel, wav.sampleRate, REFERENCE.frequency),
    }));
}

function expectBins(bins: ReturnType<typeof stereoBins>, gain: number, label: string): void {
    for (const [index, channel] of bins.entries()) {
        expect(channel.reference, `${label}: channel ${index} dry reference`).toBeGreaterThan(0.005);
        const normalized = (channel.subject / channel.reference) * (REFERENCE.levels[index] / SUBJECT.levels[index]);
        expect(Math.abs(normalized / gain - 1), `${label}: channel ${index} subject gain`).toBeLessThan(0.005);
    }
    expect(Math.abs(bins[0].subject / bins[1].subject - SUBJECT.levels[0] / SUBJECT.levels[1])).toBeLessThan(0.005);
    expect(Math.abs(bins[0].reference / bins[1].reference - REFERENCE.levels[0] / REFERENCE.levels[1])).toBeLessThan(
        0.005
    );
}

async function installStoppedWitness(page: Page): Promise<void> {
    await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Play');
    await page.evaluate(async (entry) => {
        const { transport }: typeof import('./persistedHydrationEntry') = await import(entry);
        const initial = transport.transportStore.value;
        if (
            !initial ||
            initial.isPlaying ||
            initial.isRecording ||
            initial.playheadPosition !== 0 ||
            initial.tempo !== 120
        ) {
            throw new Error('Expected initialized stopped transport at beat zero and 120 BPM');
        }
        const witness: NonNullable<typeof globalThis.stoppedGainWavWitness> = {
            initialPosition: initial.playheadPosition,
            everPlaying: false,
            everRecording: false,
            moved: false,
            unsubscribe: () => undefined,
        };
        witness.unsubscribe = transport.transportStore.subscribe((state) => {
            if (!state) {
                witness.moved = true;
                return;
            }
            if (state.isPlaying) {
                witness.everPlaying = true;
            }
            if (state.isRecording) {
                witness.everRecording = true;
            }
            if (state.playheadPosition !== witness.initialPosition) {
                witness.moved = true;
            }
        });
        globalThis.stoppedGainWavWitness = witness;
    }, ENTRY);
}

async function expectStopped(page: Page): Promise<void> {
    await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Play');
    const observed = await page.evaluate(async (entry) => {
        const { transport }: typeof import('./persistedHydrationEntry') = await import(entry);
        const witness = globalThis.stoppedGainWavWitness;
        if (!witness) {
            throw new Error('Stopped transport witness is missing');
        }
        return {
            everPlaying: witness.everPlaying,
            everRecording: witness.everRecording,
            moved: witness.moved,
            playing: transport.transportStore.value?.isPlaying,
            recording: transport.transportStore.value?.isRecording,
            position: transport.transportStore.value?.playheadPosition,
        };
    }, ENTRY);
    expect(observed).toEqual({
        everPlaying: false,
        everRecording: false,
        moved: false,
        playing: false,
        recording: false,
        position: 0,
    });
}

test('stopped Gain bypass and re-enable change delivered stereo WAV without transport transitions', async ({
    page,
}, testInfo) => {
    test.setTimeout(1_020_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await importTrack(page, 1, 'gain-subject', SUBJECT);
    await importTrack(page, 2, 'gain-reference', REFERENCE);
    await installStoppedWitness(page);

    try {
        const deviceId = await prepareGain(page);
        const enabled = await exportWav(page, testInfo.outputPath('enabled.wav'));
        await expectStopped(page);

        const bypass = page.getByRole('button', { name: 'Bypass Gain', exact: true });
        await expect(bypass).toHaveAttribute('aria-pressed', 'false');
        await bypass.click();
        const enable = page.getByRole('button', { name: 'Enable Gain', exact: true });
        await expect(enable).toHaveAttribute('aria-pressed', 'true');
        await expect.poll(async () => (await readFixture(page)).tracks[0]?.devices[0]?.bypassed).toBe(true);
        const bypassed = await exportWav(page, testInfo.outputPath('bypassed.wav'));
        await expectStopped(page);

        await enable.click();
        await expect(bypass).toHaveAttribute('aria-pressed', 'false');
        await expect.poll(async () => (await readFixture(page)).tracks[0]?.devices[0]?.bypassed).toBe(false);
        await expect.poll(async () => (await readFixture(page)).tracks[0]?.devices[0]?.id).toBe(deviceId);
        const restored = await exportWav(page, testInfo.outputPath('restored.wav'));
        await expectStopped(page);

        const activeBins = stereoBins(enabled);
        const bypassBins = stereoBins(bypassed);
        const restoredBins = stereoBins(restored);
        await testInfo.attach('stopped-gain-delivered-wav-bins', {
            contentType: 'application/json',
            body: JSON.stringify({
                sampleRate: SAMPLE_RATE,
                frames: SAMPLE_RATE,
                gainDb: GAIN_DB,
                subject: SUBJECT,
                reference: REFERENCE,
                enabled: activeBins,
                bypassed: bypassBins,
                restored: restoredBins,
            }),
        });
        expectBins(activeBins, GAIN, 'enabled');
        expectBins(bypassBins, 1, 'bypassed');
        expectBins(restoredBins, GAIN, 're-enabled');
        for (const channel of [0, 1] as const) {
            expect(Math.abs(activeBins[channel].subject / bypassBins[channel].subject / GAIN - 1)).toBeLessThan(
                0.005
            );
            expect(Math.abs(restoredBins[channel].subject / bypassBins[channel].subject / GAIN - 1)).toBeLessThan(
                0.005
            );
            expect(Math.abs(activeBins[channel].reference / bypassBins[channel].reference - 1)).toBeLessThan(0.0001);
            expect(Math.abs(restoredBins[channel].reference / bypassBins[channel].reference - 1)).toBeLessThan(0.0001);
            let maximumDifference = 0;
            for (let frame = 0; frame < enabled.length; frame += 1) {
                maximumDifference = Math.max(
                    maximumDifference,
                    Math.abs(enabled.channels[channel][frame] - restored.channels[channel][frame])
                );
            }
            expect(maximumDifference, `channel ${channel} signed PCM restoration`).toBeLessThan(0.000001);
        }
        const fixture = await readFixture(page);
        expect(fixture.tracks[0]?.devices[0]).toMatchObject({ id: deviceId, bypassed: false, gain: GAIN_DB });
        expect(fixture.tracks[1]?.devices).toEqual([]);
        for (const track of fixture.tracks) {
            expect(track).toMatchObject({ pan: 0, muted: false, toMaster: true });
        }
    } finally {
        try {
            await expectStopped(page);
        } finally {
            await page.evaluate(() => {
                globalThis.stoppedGainWavWitness?.unsubscribe();
                globalThis.stoppedGainWavWitness = undefined;
            });
        }
    }
});
