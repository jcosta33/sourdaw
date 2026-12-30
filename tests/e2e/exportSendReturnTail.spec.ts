import { readFile } from 'node:fs/promises';

import { type Locator, type Page } from '@playwright/test';

import { readWav, writeWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, open_timeline_clips, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const SAMPLE_RATE = 48_000;
const SOURCE_FRAMES = 24_000;
const TAIL_SECONDS = 2;
const EXPORT_FRAMES = SOURCE_FRAMES + TAIL_SECONDS * SAMPLE_RATE;
const BURST_START = 2_048;
const BURST_FRAMES = 1_024;
const DELAY_FRAMES = 12_000;
const EXPORT_TIMEOUT_MS = 90_000;

function sourceChannels(): Float32Array[] {
    return [
        { frequency: 1_000, level: 0.25 },
        { frequency: 1_500, level: -0.125 },
    ].map(({ frequency, level }) => {
        const samples = new Float32Array(SOURCE_FRAMES);
        for (let frame = 0; frame < BURST_FRAMES; frame += 1) {
            const envelope = Math.sin((Math.PI * frame) / (BURST_FRAMES - 1)) ** 2;
            samples[BURST_START + frame] = level * envelope * Math.sin((2 * Math.PI * frequency * frame) / SAMPLE_RATE);
        }
        return samples;
    });
}

async function importSource(page: Page, channels: Float32Array[]): Promise<void> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+k`);
    const palette = page.getByTestId('command-palette-input');
    await palette.fill('Add Audio Track');
    const addAudioTrack = page.getByRole('option').and(page.locator('#command-palette-option-add-audio-track'));
    await expect(addAudioTrack).toBeVisible();
    await addAudioTrack.click();

    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(1);
    await tracks.getByRole('row').first().click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    const fileChooser = await chooser;
    await fileChooser.setFiles({
        name: 'send-return-tail.wav',
        mimeType: 'audio/wav',
        buffer: Buffer.from(writeWav({ sampleRate: SAMPLE_RATE, channels, format: 'float32' })),
    });

    await open_timeline_clips(page);
    const clips = page.getByRole('listbox', { name: 'Timeline clips' });
    await expect(clips.getByRole('option')).toHaveCount(1);
    await expect(
        clips.getByRole('option', {
            name: 'send-return-tail, Audio 1, audio clip, start beat 0, end beat 1',
            exact: true,
        })
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(clips).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(0);
}

async function setFader(page: Page, slider: Locator, title: 'Track' | 'Master'): Promise<void> {
    await slider.locator('[data-role="fader-cap"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Enter Value', exact: true }).click();
    const prompt = page.getByRole('dialog', { name: `Enter ${title} Gain`, exact: true });
    await prompt.getByRole('textbox', { name: `Enter ${title} Gain`, exact: true }).fill('0 dB');
    await prompt.getByRole('button', { name: 'Set Gain', exact: true }).click();
    await expect(prompt).toBeHidden();
    await expect(slider).toHaveAttribute('aria-valuenow', '1');
}

async function prepareMixer(page: Page): Promise<{
    send: Locator;
    committedSend: Locator;
}> {
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByRole('button', { name: 'Create Bus' }).click();
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByText('Bus 1', { exact: true }).first()).toBeVisible();

    const dock = page.getByRole('button', { name: 'Toggle bottom dock', exact: true });
    if ((await dock.getAttribute('aria-pressed')) !== 'true') {
        await dock.click();
    }
    await page.getByRole('tablist', { name: 'Bottom dock' }).getByRole('tab', { name: 'Mixer', exact: true }).click();
    const mixer = page.getByRole('region', { name: 'Mixer panel' });
    await expect(mixer).toBeVisible();
    await page.getByRole('button', { name: 'Mixer options' }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Sends', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Inputs and Outputs', exact: true }).click();
    await page.keyboard.press('Escape');

    const audio = mixer.getByRole('row', { name: 'Audio 1 channel', exact: true });
    const bus = mixer.getByRole('row', { name: 'Bus 1 channel', exact: true });
    await expect(audio.getByRole('button', { name: 'Master', exact: true })).toBeVisible();
    await expect(bus.getByRole('button', { name: 'Master', exact: true })).toBeVisible();
    const trackGain = audio.getByRole('slider', { name: 'Audio 1 gain', exact: true });
    await setFader(page, trackGain, 'Track');
    const busGain = bus.getByRole('slider', { name: 'Bus 1 gain', exact: true });
    await setFader(page, busGain, 'Track');
    await setFader(page, page.getByTestId('master-gain').getByRole('slider', { name: 'Master gain' }), 'Master');

    await page.getByRole('button', { name: 'Track options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Select master track', exact: true }).click();
    const trim = page.getByTestId('inspector-track-gain').getByRole('slider');
    await trim.dblclick();
    await trim.getByRole('textbox').fill('100');
    await trim.getByRole('textbox').press('Enter');
    await expect(trim).toHaveAttribute('aria-valuenow', '100');

    await tracks.getByRole('row').first().click();
    const committedSend = inspector.getByRole('slider', { name: 'Send to Bus 1', exact: true });
    // The Inspector lists the send once the mixer strip has made it.
    await expect(inspector.getByRole('button', { name: 'Add send', exact: true })).toBeVisible();
    await expect(committedSend).toHaveCount(0);

    await expect(audio.getByRole('button', { name: /Toggle send to Bus 1 .*-fader/ })).toHaveText('POST');
    return {
        committedSend,
        send: audio.getByRole('slider', { name: 'Send to Bus 1', exact: true }),
    };
}

async function exportWav(page: Page, path: string): Promise<void> {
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
        await dialog.getByRole('radio', { name: 'Whole project', exact: true }).check();
        const outputChannels = dialog.getByLabel('Output channels', { exact: true });
        await outputChannels.selectOption('2');
        await expect(outputChannels).toHaveValue('2');
        await dialog.getByRole('button', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('button', { name: '32-bit', exact: true }).click();
        await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
        await dialog.getByLabel('Auto-detect', { exact: true }).setChecked(false);
        await dialog.getByLabel('Tail seconds', { exact: true }).fill(String(TAIL_SECONDS));
        await expect(dialog.getByLabel('Tail seconds', { exact: true })).toHaveValue(String(TAIL_SECONDS));
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();

        const complete = dialog.getByText(/Export complete/);
        const failed = dialog.getByText(/Export failed/);
        await expect
            .poll(async () => (await complete.isVisible()) || (await failed.isVisible()), {
                timeout: EXPORT_TIMEOUT_MS,
            })
            .toBe(true);
        await expect(failed).toBeHidden();
        await expect(complete).toBeVisible();
        await expect(dialog.getByTestId('export-lowered-summary')).toHaveText('');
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
}

async function openBusDelay(page: Page): Promise<Locator> {
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await tracks.getByText('Bus 1', { exact: true }).first().click();
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByRole('button', { name: 'Add device', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Delay', exact: true }).click();
    await expect(inspector.getByRole('button', { name: 'Bypass Delay', exact: true })).toBeVisible();
    await inspector
        .locator('[data-testid^="device-card-"]')
        .filter({ has: page.getByText('Delay', { exact: true }) })
        .click();
    const mix = inspector.getByRole('slider', { name: 'Dry/Wet', exact: true });
    await expect(mix).toBeVisible();
    await mix.focus();
    await page.keyboard.press('End');
    await expect(mix).toHaveAttribute('aria-valuenow', '1');
    return inspector;
}

async function expectDelaySettings(inspector: Locator): Promise<void> {
    await expect(inspector.getByRole('slider', { name: 'Time', exact: true })).toHaveAttribute('aria-valuenow', '250');
    const feedback = inspector.getByRole('slider', { name: 'Feedback', exact: true });
    await expect(feedback).toHaveAttribute('aria-valuenow', '0.4');
    await expect(inspector.getByRole('slider', { name: 'Dry/Wet', exact: true })).toHaveAttribute('aria-valuenow', '1');
}

async function readFloatExport(path: string): Promise<Float32Array[]> {
    const bytes = await readFile(path);
    const wav = readWav(bytes);
    expect(wav.sampleRate).toBe(SAMPLE_RATE);
    expect(wav.length).toBe(EXPORT_FRAMES);
    expect(wav.channels).toHaveLength(2);

    let formatFound = false;
    for (let offset = 12; offset + 8 <= bytes.length;) {
        const size = bytes.readUInt32LE(offset + 4);
        if (bytes.toString('ascii', offset, offset + 4) === 'fmt ') {
            expect(bytes.readUInt16LE(offset + 8), 'IEEE float format').toBe(3);
            expect(bytes.readUInt16LE(offset + 22), '32-bit sample depth').toBe(32);
            formatFound = true;
            break;
        }
        offset += 8 + size + (size % 2);
    }
    expect(formatFound, 'WAV format chunk').toBe(true);
    return wav.channels;
}

function peak(samples: Float32Array, start: number, end: number): number {
    let result = 0;
    for (let frame = start; frame < end; frame += 1) {
        result = Math.max(result, Math.abs(samples[frame]));
    }
    return result;
}

function peakFrame(samples: Float32Array, start: number, end: number): number {
    let result = start;
    for (let frame = start + 1; frame < end; frame += 1) {
        if (Math.abs(samples[frame]) > Math.abs(samples[result])) {
            result = frame;
        }
    }
    return result;
}

function rms(samples: Float32Array, start: number, end: number): number {
    let energy = 0;
    for (let frame = start; frame < end; frame += 1) {
        energy += samples[frame] ** 2;
    }
    return Math.sqrt(energy / (end - start));
}

function expectDryWindow(samples: Float32Array, source: Float32Array, label: string): void {
    let maxError = 0;
    for (let frame = 0; frame < BURST_START + BURST_FRAMES + 512; frame += 1) {
        maxError = Math.max(maxError, Math.abs(samples[frame] - source[frame]));
    }
    expect(maxError, `${label} dry source`).toBeLessThan(0.000002);
}

function expectEcho(samples: Float32Array, source: Float32Array, repeat: number, channel: number): number {
    const start = BURST_START + repeat * DELAY_FRAMES;
    const level = rms(samples, start, start + BURST_FRAMES);
    const sourceLevel = rms(source, BURST_START, BURST_START + BURST_FRAMES);
    const expected = sourceLevel * 0.4 ** (repeat - 1);
    const sourcePeak = peakFrame(source, BURST_START, BURST_START + BURST_FRAMES);
    const echoPeak = peakFrame(samples, start - 256, start + BURST_FRAMES + 256);
    const timingError = Math.abs(echoPeak - sourcePeak - repeat * DELAY_FRAMES);
    expect(timingError, `channel ${channel}, echo ${repeat} frame`).toBeLessThanOrEqual(128);

    // Feedback filtering changes the burst envelope; the first tap precedes those filters.
    expect(level, `channel ${channel}, echo ${repeat} lower decay bound`).toBeGreaterThan(expected * 0.8);
    expect(level, `channel ${channel}, echo ${repeat} upper decay bound`).toBeLessThan(expected * 1.2);
    expect(peak(samples, start - 512, start - 64), `channel ${channel}, before echo ${repeat}`).toBeLessThan(0.000002);
    expect(peak(samples, start + 256, start + BURST_FRAMES), `channel ${channel}, echo ${repeat}`).toBeGreaterThan(
        expected
    );
    return level;
}

test('mixdown preserves decaying send-return Delay echoes beyond the source clip', async ({ page }, testInfo) => {
    test.setTimeout(2 * EXPORT_TIMEOUT_MS + 120_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    const source = sourceChannels();
    await importSource(page, source);
    const { send, committedSend } = await prepareMixer(page);
    const inspector = await openBusDelay(page);
    await expectDelaySettings(inspector);

    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await tracks.getByRole('row').first().click();
    await expect(send).toHaveAttribute('aria-valuenow', '0');
    await send.focus();
    await page.keyboard.press('End');
    await expect(send).toHaveAttribute('aria-valuenow', '100');
    await expect(committedSend).toHaveAttribute('aria-valuenow', '100');
    await tracks.getByText('Bus 1', { exact: true }).first().click();
    await expectDelaySettings(inspector);

    const wetPath = testInfo.outputPath('send-return-tail.wav');
    await exportWav(page, wetPath);
    const wet = await readFloatExport(wetPath);

    await tracks.getByRole('row').first().click();
    await send.focus();
    await page.keyboard.press('Home');
    await expect(send).toHaveAttribute('aria-valuenow', '0');
    await expect(committedSend).toHaveAttribute('aria-valuenow', '0');
    const dryPath = testInfo.outputPath('zero-send-tail.wav');
    await exportWav(page, dryPath);
    const dry = await readFloatExport(dryPath);

    for (const [channel, sourceSamples] of source.entries()) {
        expectDryWindow(wet[channel], sourceSamples, `channel ${channel}, send on`);
        expectDryWindow(dry[channel], sourceSamples, `channel ${channel}, send off`);
        const dryRemainder = peak(dry[channel], BURST_START + BURST_FRAMES, EXPORT_FRAMES);
        expect(dryRemainder, `channel ${channel}, zero-send silence`).toBe(0);
        expect(peak(wet[channel], SOURCE_FRAMES, EXPORT_FRAMES), `channel ${channel}, wet tail`).toBeGreaterThan(0.01);

        const first = expectEcho(wet[channel], sourceSamples, 1, channel);
        const second = expectEcho(wet[channel], sourceSamples, 2, channel);
        const seventh = expectEcho(wet[channel], sourceSamples, 7, channel);
        expect(second / first, `channel ${channel}, first feedback decay`).toBeGreaterThan(0.32);
        expect(second / first, `channel ${channel}, first feedback decay`).toBeLessThan(0.48);
        expect(seventh / first, `channel ${channel}, seventh feedback decay`).toBeGreaterThan(0.0032);
        expect(seventh / first, `channel ${channel}, seventh feedback decay`).toBeLessThan(0.005);
    }
});
