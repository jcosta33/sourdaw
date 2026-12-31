import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';
import { readWav, writeWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, open_timeline_clips, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const SAMPLE_RATE = 48_000;
const CEILING_DB = -6;
const CEILING = 10 ** (CEILING_DB / 20);
const CHANNELS = [
    { frequency: 1_000, quiet: 0.12, high: 0.94 },
    { frequency: 1_500, quiet: -0.08, high: -0.78 },
];
const PCM_TOLERANCE = 0.00001;
const RESTORATION_TOLERANCE = 0.000001;

type Wav = ReturnType<typeof readWav>;

function sourceChannels(): Float32Array[] {
    return CHANNELS.map(({ frequency, quiet, high }) => {
        const samples = new Float32Array(SAMPLE_RATE);
        for (let frame = 0; frame < samples.length; frame += 1) {
            let level = quiet;
            if (frame >= SAMPLE_RATE / 2) {
                level = high;
            }
            samples[frame] = level * Math.sin((2 * Math.PI * frequency * frame) / SAMPLE_RATE);
        }
        return samples;
    });
}

async function readFixture(page: Page) {
    return page.evaluate(async (entry) => {
        const { arrangement, transport }: typeof import('./persistedHydrationEntry') = await import(entry);
        const tracks = arrangement.trackStore.value?.tracks ?? [];
        const subject = tracks.find((track) => track.name === 'Audio 1');
        const master = tracks.find((track) => track.kind === 'master');
        return {
            trackCount: tracks.filter((track) => track.kind !== 'master').length,
            gain: subject?.gain,
            pan: subject?.pan,
            muted: subject?.muted,
            toMaster: subject?.outputId === master?.id,
            master: { gain: master?.gain, pan: master?.pan, muted: master?.muted, devices: master?.devices.length },
            masterGain: transport.transportStore.value?.masterGain,
            playing: transport.transportStore.value?.isPlaying,
            recording: transport.transportStore.value?.isRecording,
            position: transport.transportStore.value?.playheadPosition,
            tempo: transport.transportStore.value?.tempo,
            devices: subject?.devices.map((device) => ({
                id: device.id,
                type: device.type,
                bypassed: device.bypassed,
                parameters: device.parameterValues,
            })),
        };
    }, ENTRY);
}

async function importSource(page: Page, channels: Float32Array[]): Promise<void> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+k`);
    await page.getByTestId('command-palette-input').fill('Add Audio Track');
    await page.getByRole('option').and(page.locator('#command-palette-option-add-audio-track')).click();
    const track = page
        .getByRole('grid', { name: /Track list/i })
        .first()
        .getByRole('row')
        .filter({ has: page.getByText('Audio 1', { exact: true }) });
    await expect(track).toHaveCount(1);
    await track.getByText('Audio 1', { exact: true }).click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    const fileChooser = await chooser;
    await fileChooser.setFiles({
        name: 'crust-signed-stereo.wav',
        mimeType: 'audio/wav',
        buffer: Buffer.from(writeWav({ sampleRate: SAMPLE_RATE, channels, format: 'float32' })),
    });
    await open_timeline_clips(page);
    const clips = page.getByRole('listbox', { name: 'Timeline clips' });
    await expect(clips.getByRole('option')).toHaveCount(1);
    await expect(
        clips.getByRole('option', {
            name: 'crust-signed-stereo, Audio 1, audio clip, start beat 0, end beat 2',
            exact: true,
        })
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(clips).toBeHidden();
    await page.keyboard.press('Escape');
    await expect
        .poll(() =>
            page.evaluate(async (entry) => {
                const { arrangement, audio }: typeof import('./persistedHydrationEntry') = await import(entry);
                const track = arrangement.trackStore.value?.tracks.find((candidate) => candidate.name === 'Audio 1');
                const clip = track?.clips[0];
                if (!clip?.audioBufferId) {
                    return null;
                }
                const buffer = audio.getCachedAudioBuffer({ bufferId: clip.audioBufferId });
                return {
                    clips: track?.clips.length,
                    start: clip.startBeat,
                    frames: buffer?.length,
                    channels: buffer?.numberOfChannels,
                };
            }, ENTRY)
        )
        .toEqual({ clips: 1, start: 0, frames: SAMPLE_RATE, channels: 2 });
}

/** Oversampling takes a choice only while the saturator is on and mixed in, so this leaves it off again after. */
async function chooseOversamplingOff(controls: Locator): Promise<void> {
    const saturation = controls.getByRole('button', { name: 'Saturation', exact: true });
    await expect(saturation).toHaveAttribute('aria-pressed', 'false');
    await saturation.click();
    await expect(saturation).toHaveAttribute('aria-pressed', 'true');
    const mix = controls.getByRole('slider', { name: 'Mix', exact: true });
    await mix.press('ArrowUp');
    await expect(mix).toHaveAttribute('aria-valuenow', '1');

    const oversampling = controls.getByRole('group', { name: 'Oversampling', exact: true });
    const off = oversampling.getByRole('button', { name: 'Off', exact: true });
    await off.click();
    await expect(off).toHaveAttribute('aria-pressed', 'true');
    await saturation.click();
    await expect(saturation).toHaveAttribute('aria-pressed', 'false');
}

async function prepareCrust(page: Page): Promise<string> {
    const toggle = page.getByTestId('toggle-inspector');
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') {
        await toggle.click();
    }
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await page.getByRole('button', { name: 'Track options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Select master track', exact: true }).click();
    const gain = inspector.getByTestId('inspector-track-gain').getByRole('slider');
    await gain.dblclick();
    await gain.getByRole('textbox').fill('100');
    await gain.getByRole('textbox').press('Enter');
    await expect(gain).toHaveAttribute('aria-valuenow', '100');

    const dock = page.getByTestId('toggle-bottom-dock');
    if ((await dock.getAttribute('aria-pressed')) !== 'true') {
        await dock.click();
    }
    await page.getByRole('tablist', { name: 'Bottom dock' }).getByRole('tab', { name: 'Mixer', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Mixer panel' })).toBeVisible();
    const masterGain = page.getByTestId('master-gain').getByRole('slider', { name: 'Master gain', exact: true });
    await masterGain.locator('[data-role="fader-cap"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Enter Value', exact: true }).click();
    const prompt = page.getByRole('dialog', { name: 'Enter Master Gain' });
    await prompt.getByRole('textbox', { name: 'Enter Master Gain' }).fill('0 dB');
    await prompt.getByRole('button', { name: 'Set Gain', exact: true }).click();
    await expect.poll(async () => Number(await masterGain.getAttribute('aria-valuenow'))).toBeCloseTo(1, 5);
    await dock.click();
    await expect(dock).toHaveAttribute('aria-pressed', 'false');

    await page
        .getByRole('grid', { name: /Track list/i })
        .first()
        .getByRole('row')
        .filter({ has: page.getByText('Audio 1', { exact: true }) })
        .getByText('Audio 1', { exact: true })
        .click();
    await gain.dblclick();
    await gain.getByRole('textbox').fill('100');
    await gain.getByRole('textbox').press('Enter');
    await expect(gain).toHaveAttribute('aria-valuenow', '100');
    await inspector.getByTestId('add-device-button').click();
    await page.getByRole('menuitem', { name: 'Crust', exact: true }).click();
    await expect(inspector.getByRole('button', { name: 'Bypass Crust', exact: true })).toBeVisible();
    await expect.poll(async () => (await readFixture(page)).devices?.map((device) => device.type)).toEqual(['crust']);
    const deviceId = (await readFixture(page)).devices?.[0]?.id;
    if (!deviceId) {
        throw new Error('UI-created Crust device is missing');
    }
    await inspector.getByTestId(`device-card-${deviceId}`).click();
    const controls = page.getByRole('region', { name: 'Crust controls', exact: true });
    await expect(controls.getByRole('slider', { name: 'Push, input gain', exact: true })).toHaveAttribute(
        'aria-valuenow',
        '0'
    );
    const ceiling = controls.getByRole('spinbutton', { name: 'Output ceiling in dBTP', exact: true });
    await ceiling.fill(String(CEILING_DB));
    await ceiling.press('Enter');
    // The field shows a figure with a true minus sign.
    await expect(ceiling).toHaveValue(String(CEILING_DB).replace('-', '−'));
    const truePeak = controls.getByRole('button', { name: 'True peak', exact: true });
    await expect(truePeak).toHaveAttribute('aria-pressed', 'true');
    await truePeak.click();
    await expect(truePeak).toHaveAttribute('aria-pressed', 'false');
    await chooseOversamplingOff(controls);
    const views = page.getByRole('tablist', { name: 'Crust sections', exact: true });
    await views.getByRole('tab', { name: 'Routing', exact: true }).click();
    await controls.getByRole('combobox', { name: 'Dither mode', exact: true }).selectOption('off');
    await expect(controls.getByRole('combobox', { name: 'Dither mode', exact: true })).toHaveValue('off');
    await expect
        .poll(async () => (await readFixture(page)).devices?.[0]?.parameters)
        .toMatchObject({
            gain: 0,
            ceiling: CEILING_DB,
            truePeak: 0,
            oversampling: 1,
            satEnabled: 0,
            dither: 0,
        });
    await page.getByRole('button', { name: 'Close Crust', exact: true }).click();
    await expect(controls).toBeHidden();
    return deviceId;
}

async function exportWav(page: Page, path: string): Promise<Wav> {
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
        for (const name of ['MP3 Lossy crust', 'FLAC', 'Ogg Vorbis', 'Opus']) {
            await expect(dialog.getByRole('checkbox', { name: new RegExp(name) })).toHaveAttribute(
                'aria-checked',
                'false'
            );
        }
        await dialog.getByRole('radio', { name: 'Whole project', exact: true }).check();
        await dialog.getByLabel('Output channels', { exact: true }).selectOption('2');
        await dialog.getByRole('button', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('button', { name: '32-bit', exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
        await dialog.getByRole('button', { name: 'Off', exact: true }).click();
        await expect(dialog.getByRole('button', { name: 'As mixed', exact: true })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
        await expect(dialog.getByRole('button', { name: 'Off', exact: true })).toHaveAttribute('aria-pressed', 'true');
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
        await expect(dialog).toBeHidden({ timeout: 10_000 });
    } finally {
        await capture.dispose();
    }

    const bytes = await readFile(path);
    expect(bytes.toString('ascii', 12, 16)).toBe('fmt ');
    expect(bytes.readUInt16LE(20), 'delivered WAV uses IEEE float').toBe(3);
    expect(bytes.readUInt16LE(34)).toBe(32);
    const wav = readWav(bytes);
    expect(wav.sampleRate).toBe(SAMPLE_RATE);
    expect(wav.length).toBe(SAMPLE_RATE);
    expect(wav.channels).toHaveLength(2);
    for (const channel of wav.channels) {
        expect(channel.every(Number.isFinite), 'all delivered PCM is finite').toBe(true);
    }
    return wav;
}

function measure(samples: Float32Array, source: Float32Array, first: number, last: number) {
    let peak = 0;
    let minimum = 0;
    let maximum = 0;
    let error = 0;
    for (let frame = first; frame < last; frame += 1) {
        const sample = samples[frame];
        peak = Math.max(peak, Math.abs(sample));
        minimum = Math.min(minimum, sample);
        maximum = Math.max(maximum, sample);
        error = Math.max(error, Math.abs(sample - source[frame]));
    }
    return { peak, minimum, maximum, error };
}

async function expectFixture(page: Page, deviceId: string, bypassed: boolean): Promise<void> {
    const fixture = await readFixture(page);
    expect(fixture).toMatchObject({
        trackCount: 1,
        gain: 1,
        pan: 0,
        muted: false,
        toMaster: true,
        master: { gain: 1, pan: 0, muted: false, devices: 0 },
        masterGain: 100,
        playing: false,
        recording: false,
        position: 0,
        tempo: 120,
    });
    expect(fixture.devices).toHaveLength(1);
    expect(fixture.devices?.[0]).toMatchObject({
        id: deviceId,
        type: 'crust',
        bypassed,
        parameters: { gain: 0, ceiling: CEILING_DB, truePeak: 0, oversampling: 1, satEnabled: 0, dither: 0 },
    });
}

test('Crust limiter ceiling, bypass and re-enable reach delivered stereo WAV', async ({ page }, testInfo) => {
    test.setTimeout(1_020_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    const source = sourceChannels();
    await importSource(page, source);
    const deviceId = await prepareCrust(page);
    await expectFixture(page, deviceId, false);
    const enabled = await exportWav(page, testInfo.outputPath('crust-enabled.wav'));
    await expectFixture(page, deviceId, false);

    const bypass = page.getByRole('button', { name: 'Bypass Crust', exact: true });
    await expect(bypass).toHaveAttribute('aria-pressed', 'false');
    await bypass.click();
    const enable = page.getByRole('button', { name: 'Enable Crust', exact: true });
    await expect(enable).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => (await readFixture(page)).devices?.[0]?.bypassed).toBe(true);
    const bypassed = await exportWav(page, testInfo.outputPath('crust-bypassed.wav'));
    await expectFixture(page, deviceId, true);

    await enable.click();
    await expect(bypass).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(async () => (await readFixture(page)).devices?.[0]?.bypassed).toBe(false);
    const restored = await exportWav(page, testInfo.outputPath('crust-restored.wav'));
    await expectFixture(page, deviceId, false);

    const evidence = source.map((channel, index) => {
        const quietStart = SAMPLE_RATE / 10;
        const quietEnd = (SAMPLE_RATE * 3) / 10;
        const highStart = (SAMPLE_RATE * 7) / 10;
        const highEnd = (SAMPLE_RATE * 9) / 10;
        const activeQuiet = measure(enabled.channels[index], channel, quietStart, quietEnd);
        const activeHigh = measure(enabled.channels[index], channel, highStart, highEnd);
        const restoredQuiet = measure(restored.channels[index], channel, quietStart, quietEnd);
        const restoredHigh = measure(restored.channels[index], channel, highStart, highEnd);
        const dry = measure(bypassed.channels[index], channel, SAMPLE_RATE / 100, (SAMPLE_RATE * 99) / 100);
        const restoration = measure(restored.channels[index], enabled.channels[index], 0, SAMPLE_RATE);
        const active = measure(enabled.channels[index], channel, 0, SAMPLE_RATE);
        const reenabled = measure(restored.channels[index], channel, 0, SAMPLE_RATE);
        return {
            channel: index,
            activeQuiet,
            activeHigh,
            restoredQuiet,
            restoredHigh,
            dry,
            restoration,
            active,
            reenabled,
        };
    });
    await testInfo.attach('crust-offline-delivered-pcm', {
        contentType: 'application/json',
        body: JSON.stringify({
            sampleRate: SAMPLE_RATE,
            frames: SAMPLE_RATE,
            ceilingDb: CEILING_DB,
            source: CHANNELS,
            evidence,
        }),
    });
    for (const channel of evidence) {
        expect(channel.active.peak, `channel ${channel.channel} enabled sample ceiling`).toBeLessThanOrEqual(
            CEILING + PCM_TOLERANCE
        );
        expect(channel.reenabled.peak, `channel ${channel.channel} restored sample ceiling`).toBeLessThanOrEqual(
            CEILING + PCM_TOLERANCE
        );
        for (const high of [channel.activeHigh, channel.restoredHigh]) {
            expect(high.maximum).toBeGreaterThan(0.2);
            expect(high.minimum).toBeLessThan(-0.2);
            expect(high.peak).toBeLessThan(channel.dry.peak - 0.1);
        }
        for (const quiet of [channel.activeQuiet, channel.restoredQuiet]) {
            expect(quiet.maximum).toBeGreaterThan(0.05);
            expect(quiet.minimum).toBeLessThan(-0.05);
            expect(quiet.error, 'quiet material keeps signed source PCM').toBeLessThan(PCM_TOLERANCE);
        }
        expect(channel.dry.maximum, 'bypass positive source peak clears ceiling').toBeGreaterThan(CEILING + 0.2);
        expect(channel.dry.minimum, 'bypass negative source peak clears ceiling').toBeLessThan(-CEILING - 0.2);
        // Unity trims and an interior interval exclude clip fades; float32 rounding allows ten ppm full scale.
        expect(channel.dry.error, 'bypass keeps channel, polarity and source amplitude').toBeLessThan(PCM_TOLERANCE);
        // Independent offline renders with dither off have no random state; allow one ppm for float32 DSP rounding.
        expect(channel.restoration.error, 're-enabled signed PCM matches initial limiting').toBeLessThan(
            RESTORATION_TOLERANCE
        );
    }
});
