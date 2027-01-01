import { env } from 'node:process';

import { type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { buildSineWav } from './audioClipFixture';
import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';

/** A reading as a number: the panel prints a true minus sign, and an infinity for silence. */
function readingValue(reading: string, label: 'In' | 'Out'): number {
    return Number.parseFloat(reading.replace(`${label} `, '').replace('−', '-').replace('∞', 'Infinity'));
}

function metric(controls: Locator, label: 'In' | 'Out'): Locator {
    return controls.getByText(new RegExp(`^${label} `));
}

async function readMeters(controls: Locator): Promise<{ input: number; output: number }> {
    const input = readingValue(await metric(controls, 'In').innerText(), 'In');
    const output = readingValue(await metric(controls, 'Out').innerText(), 'Out');
    return { input, output };
}

type PlayingMeters = { playing: boolean; seconds: number; input: number; output: number };

async function readPlayingMeters(page: Page): Promise<PlayingMeters> {
    return page.evaluate(async (entry) => {
        const { transport }: typeof import('./persistedHydrationEntry') = await import(entry);
        const controls = document.querySelector('[aria-label="Bacteria controls"]');
        const readMetric = (label: string): number => {
            const span = Array.from(controls?.querySelectorAll('span') ?? []).find((element) =>
                element.textContent.startsWith(`${label} `)
            );
            const reading = span?.textContent.replace(`${label} `, '') ?? '';
            return Number.parseFloat(reading.replace('−', '-').replace('∞', 'Infinity'));
        };
        return {
            playing: transport.transportStore.value?.isPlaying === true,
            seconds: transport.readSecondsAtBeat({ beat: transport.playheadPositionRef.current }),
            input: readMetric('In'),
            output: readMetric('Out'),
        };
    }, ENTRY);
}

function buildToneWithSilence(): Buffer {
    const wav = buildSineWav(30);
    const headerBytes = 44;
    const sampleRate = 44100;
    const bytesPerSample = 2;
    wav.fill(0, headerBytes + 15 * sampleRate * bytesPerSample);
    return wav;
}

async function importToneOnAudioTrack(page: Page): Promise<void> {
    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    const rows = tracks.locator('[data-track-id]');
    const existing = await rows.evaluateAll((elements) =>
        elements.map((element) => element.getAttribute('data-track-id'))
    );
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add Audio Track');
    await page.getByRole('option', { name: 'Add Audio Track' }).click();

    await expect(rows).toHaveCount(existing.length + 1);
    const addedId = await rows.evaluateAll(
        (elements, previous) =>
            elements.map((element) => element.getAttribute('data-track-id')).find((id) => !previous.includes(id)),
        existing
    );
    if (!addedId) {
        throw new Error('Added audio track is missing');
    }
    const row = tracks.locator(`[data-track-id="${addedId}"]`);
    await row.click({ button: 'right' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    const fileChooser = await chooser;
    await fileChooser.setFiles({ name: 'bacteria-tone.wav', mimeType: 'audio/wav', buffer: buildToneWithSilence() });
    await row.click();
}

test('Bacteria input and output meters follow a playing track and output trim', async ({ page }) => {
    test.setTimeout(120000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await importToneOnAudioTrack(page);

    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByRole('button', { name: 'Add device' }).click();
    await page.getByRole('menuitem', { name: 'Bacteria', exact: true }).click();
    await inspector.getByRole('button', { name: 'Bypass Bacteria' }).waitFor();
    await inspector.getByText('Bacteria', { exact: true }).first().click();
    const controls = page.getByRole('region', { name: 'Bacteria controls' });
    const output = controls.getByRole('slider', { name: 'Output', exact: true });
    await expect(output).toHaveAttribute('aria-valuenow', '0');

    await page.getByTestId('transport-play').click();
    await expect
        .poll(
            async () => {
                const levels = await readMeters(controls);
                return levels.input > -30 && levels.output > -30;
            },
            { timeout: 6000 }
        )
        .toBe(true);

    const beforeTrim = await readMeters(controls);
    expect(beforeTrim.input).toBeGreaterThan(-30);
    expect(beforeTrim.output).toBeGreaterThan(-30);

    await output.focus();
    await page.keyboard.press('Home');
    await expect(output).toHaveAttribute('aria-valuenow', '-24');
    await expect
        .poll(
            async () => {
                const levels = await readMeters(controls);
                return (
                    levels.input > -30 &&
                    Math.abs(levels.input - beforeTrim.input) < 3 &&
                    levels.output < beforeTrim.output - 12 &&
                    levels.output < levels.input - 12 &&
                    levels.output > -60
                );
            },
            { timeout: 5000 }
        )
        .toBe(true);

    await expect
        .poll(
            async () => {
                const levels = await readPlayingMeters(page);
                return (
                    levels.playing &&
                    levels.seconds > 17 &&
                    levels.seconds < 29 &&
                    levels.input < -60 &&
                    levels.output < -60
                );
            },
            { timeout: 25000 }
        )
        .toBe(true);
    await page.getByTestId('transport-stop').click();
});
