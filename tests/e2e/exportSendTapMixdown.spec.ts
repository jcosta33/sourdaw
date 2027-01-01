import { readFile } from 'node:fs/promises';

import { type Locator, type Page } from '@playwright/test';

import { readWav, writeWav } from '../../scripts/listening/readWav';

import { expect, test } from './e2eTest';
import { launch_new_project, open_timeline_clips, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const SAMPLE_RATE = 48_000;
const FRAME_COUNT = 24_000;

function sourceChannels(): Float32Array[] {
    const left = new Float32Array(FRAME_COUNT);
    const right = new Float32Array(FRAME_COUNT);
    for (const [start, end, leftLevel, rightLevel] of [
        [2_048, 6_000, 0.25, -0.125],
        [6_000, 11_000, -0.375, 0.0625],
        [11_000, 16_000, 0.125, 0.3125],
        [16_000, 21_952, -0.25, -0.0625],
    ] as const) {
        left.fill(leftLevel, start, end);
        right.fill(rightLevel, start, end);
    }
    return [left, right];
}

async function importSource(page: Page, channels: Float32Array[]): Promise<void> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+k`);
    const palette = page.getByTestId('command-palette-input');
    await palette.fill('Add Audio Track');
    await expect(page.getByRole('option', { name: /^Add Audio Track/ })).toBeVisible();
    await palette.press('Enter');

    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByRole('row')).toHaveCount(1);
    await tracks.getByRole('row').first().click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    const fileChooser = await chooser;
    await fileChooser.setFiles({
        name: 'send-tap.wav',
        mimeType: 'audio/wav',
        buffer: Buffer.from(writeWav({ sampleRate: SAMPLE_RATE, channels, format: 'pcm16' })),
    });

    await open_timeline_clips(page);
    const clips = page.getByRole('listbox', { name: 'Timeline clips' });
    await expect(clips.getByRole('option')).toHaveCount(1);
    await expect(
        clips.getByRole('option', { name: 'send-tap, Audio 1, audio clip, start beat 0, end beat 1', exact: true })
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(clips).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Playback options' })).toHaveCount(0);
}

async function setFader(page: Page, slider: Locator, title: 'Track' | 'Master', value: '0 dB' | '-∞'): Promise<void> {
    await slider.locator('[data-role="fader-cap"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Enter Value', exact: true }).click();
    const promptName = `Enter ${title.toLowerCase()} gain`;
    const prompt = page.getByRole('dialog', { name: promptName, exact: true });
    await prompt.getByRole('textbox', { name: promptName, exact: true }).fill(value);
    await prompt.getByRole('button', { name: 'Set gain', exact: true }).click();
    await expect(prompt).toBeHidden();
    await expect(slider).toHaveAttribute('aria-valuenow', value === '-∞' ? '0' : '1');
}

async function prepareMixer(page: Page): Promise<{
    trackGain: Locator;
    busGain: Locator;
    send: Locator;
    sendRow: Locator;
    committedSend: Locator;
}> {
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByRole('button', { name: 'Create Bus' }).click();
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(tracks.getByText('Bus 1', { exact: true }).first()).toBeVisible();

    const dock = page.getByTestId('toggle-bottom-dock');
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
    await setFader(page, trackGain, 'Track', '0 dB');
    const busGain = bus.getByRole('slider', { name: 'Bus 1 gain', exact: true });
    await setFader(page, busGain, 'Track', '0 dB');
    await setFader(
        page,
        page.getByTestId('master-gain').getByRole('slider', { name: 'Master gain' }),
        'Master',
        '0 dB'
    );

    await page.getByRole('button', { name: 'Track options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Select Master Track', exact: true }).click();
    const trim = page.getByTestId('inspector-track-gain');
    await trim.getByRole('spinbutton').dblclick();
    await trim.getByRole('textbox').fill('0');
    await trim.getByRole('textbox').press('Enter');
    await expect(trim.getByRole('spinbutton')).toHaveAttribute('aria-valuetext', '0.0 dB');

    const audioRow = tracks.getByRole('row').filter({ has: page.getByText('Audio 1', { exact: true }) });
    await audioRow.getByText('Audio 1', { exact: true }).click({ position: { x: 8, y: 8 } });
    await expect(audioRow).toHaveAttribute('aria-selected', 'true');
    const committedSend = inspector.getByRole('slider', { name: 'Send to Bus 1', exact: true });
    // The Inspector lists the send once the mixer strip has made it.
    await expect(inspector.getByRole('heading', { name: 'Audio 1', exact: true })).toBeVisible();
    await expect(inspector.getByRole('button', { name: 'Add send', exact: true })).toBeVisible();
    await expect(committedSend).toHaveCount(0);

    return {
        trackGain,
        busGain,
        committedSend,
        send: audio.getByRole('slider', { name: 'Send to Bus 1', exact: true }),
        sendRow: audio.getByRole('group', { name: /^Bus 1(, pre-fader)?$/ }),
    };
}

async function exportWav(page: Page, path: string): Promise<void> {
    const capture = await installFilePickerCapture(page, path);
    try {
        await page.getByTestId('project-name').click();
        await page.getByRole('menuitem', { name: /^Export Audio/ }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('export-format-wav')).toBeChecked();
        await expect(dialog.getByRole('checkbox', { name: 'MP3', exact: true })).not.toBeChecked();
        await expect(dialog.getByRole('checkbox', { name: /FLAC/i })).not.toBeChecked();
        await dialog.getByRole('radio', { name: 'Whole project', exact: true }).check();
        await dialog.getByRole('radio', { name: '48.0k', exact: true }).click();
        await dialog.getByRole('radio', { name: '32-bit', exact: true }).click();
        await dialog.getByRole('radio', { name: 'As mixed', exact: true }).click();
        await dialog.getByLabel('Auto-detect', { exact: true }).setChecked(false);
        await dialog.getByLabel('Tail seconds', { exact: true }).fill('0');
        await expect(dialog.getByLabel('Tail seconds', { exact: true })).toHaveValue('0');
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();

        const complete = dialog.getByText(/Export complete/);
        const failed = dialog.getByText(/Export failed/);
        await expect
            .poll(async () => (await complete.isVisible()) || (await failed.isVisible()), { timeout: 90_000 })
            .toBe(true);
        await expect(failed).toBeHidden();
        await expect(complete).toBeVisible();
        await expect(dialog.getByTestId('export-lowered-summary')).toHaveText('');
        await capture.waitForClose();
        capture.assertHealthy();
        expect(capture.closeCount()).toBe(1);
        expect(capture.abortCount()).toBe(0);
        expect(capture.bytesWritten()).toBeGreaterThan(0);
        await expect(dialog).toBeHidden({ timeout: 10_000 });
    } finally {
        await capture.dispose();
    }
}

async function expectMix(path: string, source: Float32Array[], gain: number): Promise<void> {
    const wav = readWav(await readFile(path));
    expect(wav.sampleRate).toBe(SAMPLE_RATE);
    expect(wav.length).toBe(FRAME_COUNT);
    expect(wav.channels).toHaveLength(2);
    for (const [channel, samples] of wav.channels.entries()) {
        expect(samples).toHaveLength(FRAME_COUNT);
        for (const start of [1_000, 3_000, 7_000, 13_000, 18_000, 23_000]) {
            let maxError = 0;
            for (let frame = start; frame < start + 128; frame += 1) {
                maxError = Math.max(maxError, Math.abs(samples[frame] - source[channel][frame] * gain));
            }
            expect(maxError, `channel ${channel}, window ${start}, gain ${gain}`).toBeLessThanOrEqual(
                gain === 0 ? 0 : 0.000002
            );
        }
    }
}

test('mixdown renders pre-fader sends independently of the source fader', async ({ page }, testInfo) => {
    test.setTimeout(600_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    const source = sourceChannels();
    await importSource(page, source);
    const { trackGain, busGain, send, sendRow, committedSend } = await prepareMixer(page);

    await expect(send).toHaveAttribute('aria-valuenow', '0');
    await send.focus();
    await page.keyboard.press('End');
    await expect(send).toHaveAttribute('aria-valuenow', '100');
    await expect(sendRow).toHaveAccessibleName('Bus 1');
    await expect(committedSend).toHaveAttribute('aria-valuenow', '100');
    await expect(trackGain).toHaveAttribute('aria-valuenow', '1');
    const postUnity = testInfo.outputPath('post-unity.wav');
    await exportWav(page, postUnity);
    await expectMix(postUnity, source, 2);

    await setFader(page, busGain, 'Track', '-∞');
    const mixer = page.getByRole('region', { name: 'Mixer panel' });
    const audio = mixer.getByRole('row', { name: 'Audio 1 channel', exact: true });
    const bus = mixer.getByRole('row', { name: 'Bus 1 channel', exact: true });
    await expect(audio.getByRole('button', { name: 'Master', exact: true })).toBeVisible();
    await expect(bus.getByRole('button', { name: 'Master', exact: true })).toBeVisible();
    await expect(trackGain).toHaveAttribute('aria-valuenow', '1');
    await expect(send).toHaveAttribute('aria-valuenow', '100');
    await expect(committedSend).toHaveAttribute('aria-valuenow', '100');
    await expect(sendRow).toHaveAccessibleName('Bus 1');
    const postReturnClosed = testInfo.outputPath('post-return-closed.wav');
    await exportWav(page, postReturnClosed);
    await expectMix(postReturnClosed, source, 1);

    await setFader(page, busGain, 'Track', '0 dB');
    await setFader(page, trackGain, 'Track', '-∞');
    await expect(send).toHaveAttribute('aria-valuenow', '100');
    await expect(sendRow).toHaveAccessibleName('Bus 1');
    await expect(committedSend).toHaveAttribute('aria-valuenow', '100');
    const postSilent = testInfo.outputPath('post-silent.wav');
    await exportWav(page, postSilent);
    await expectMix(postSilent, source, 0);

    await send.press('Shift+F10');
    await page.getByRole('menuitemcheckbox', { name: 'Pre-fader' }).click();
    await expect(sendRow).toHaveAccessibleName('Bus 1, pre-fader');
    await expect(send).toHaveAttribute('aria-valuenow', '100');
    await expect(committedSend).toHaveAttribute('aria-valuenow', '100');
    await expect(trackGain).toHaveAttribute('aria-valuenow', '0');
    const preUnity = testInfo.outputPath('pre-unity.wav');
    await exportWav(page, preUnity);
    await expectMix(preUnity, source, 1);

    await send.focus();
    await page.keyboard.press('Home');
    await expect(send).toHaveAttribute('aria-valuenow', '0');
    await expect(committedSend).toHaveAttribute('aria-valuenow', '0');
    await expect(sendRow).toHaveAccessibleName('Bus 1, pre-fader');
    await expect(trackGain).toHaveAttribute('aria-valuenow', '0');
    const preClosed = testInfo.outputPath('pre-closed.wav');
    await exportWav(page, preClosed);
    await expectMix(preClosed, source, 0);
});
