import { readFile } from 'node:fs/promises';
import { env } from 'node:process';

import { type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { installFilePickerCapture } from './exportFilePickerCapture';

const EXPORT_TIMEOUT_MS = 120_000;
const SUCCESS_AUTO_CLOSE_MS = 2500;
const CLOCK_PAUSE_LEAD_MS = 500;

async function expectEditableSession(dialog: Locator): Promise<void> {
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('group', { name: 'Export summary' })).toBeVisible();
    await expect(dialog.getByText('Export complete.', { exact: true })).toBeHidden();
    await expect(dialog.getByRole('progressbar')).toBeHidden();
    await expect(dialog.getByRole('button', { name: 'Export mixdown', exact: true })).toBeEnabled();
    const tail = dialog.getByLabel('Tail seconds', { exact: true });
    await expect(tail).toBeEnabled();
    await tail.fill('0.1');
    await expect(tail).toHaveValue('0.1');
    await tail.fill('0');
    await expect(tail).toHaveValue('0');
}

async function configureWav(dialog: Locator): Promise<void> {
    const wav = dialog.getByTestId('export-format-wav');
    await expect(wav).toBeChecked();
    for (const format of ['mp3', 'flac', 'ogg', 'opus']) {
        await expect(dialog.getByTestId(`export-format-${format}`)).not.toBeChecked();
    }
    const mp3 = dialog.getByTestId('export-format-mp3');
    await mp3.check();
    await expect(mp3).toBeChecked();
    await mp3.uncheck();
    await expect(mp3).not.toBeChecked();
    await expect(wav).toBeChecked();
    await dialog.getByRole('radio', { name: 'Loop region (beat 0.00 → 1.00)', exact: true }).check();
    await dialog.getByLabel('Auto-detect', { exact: true }).uncheck();
    await dialog.getByLabel('Tail seconds', { exact: true }).fill('0');
    await dialog.getByRole('radio', { name: 'As mixed', exact: true }).click();
}

async function openWithShortcut(page: Page): Promise<void> {
    const isMac = await page.evaluate(() => navigator.platform.toUpperCase().includes('MAC'));
    await page.keyboard.press(isMac ? 'Meta+Shift+E' : 'Control+Shift+E');
}

test('a completed export cannot close a newly opened editable export session', async ({ page }, testInfo) => {
    test.setTimeout(EXPORT_TIMEOUT_MS * 2 + 60_000);
    const first = await installFilePickerCapture(page, testInfo.outputPath('first-session.wav'));
    let second: Awaited<ReturnType<typeof installFilePickerCapture>> | undefined;
    try {
        // Install before navigation so every app timer belongs to the controlled clock.
        await page.clock.install();
        await setupWorkspace(page);
        await launch_new_project(page);
        const entry = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
        await page.evaluate(async (url) => {
            const { command, audio, crdt }: typeof import('./persistedHydrationEntry') = await import(url);
            const trackId = crypto.randomUUID();
            await command.executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
            await command.executeAppAction({
                type: 'addTrack',
                payload: { id: trackId, name: 'Export session signal', kind: 'audio' },
            });
            const buffer = new AudioBuffer({ numberOfChannels: 2, length: 24_000, sampleRate: 48_000 });
            buffer.getChannelData(0).fill(0.05);
            buffer.getChannelData(1).fill(-0.025);
            const audioBufferId = audio.cacheAudioBuffer({ buffer });
            await command.executeAppAction({
                type: 'addClip',
                payload: { trackId, name: 'Session signal', type: 'audio', startBeat: 0, endBeat: 1, audioBufferId },
            });
            await command.executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 0, endBeat: 1 } });
            crdt.settlePendingProjectWritesAndCaptureRevision();
        }, entry);

        await openWithShortcut(page);
        const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
        await expect(dialog).toBeVisible();
        await configureWav(dialog);
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();
        await expect(dialog.getByText('Export complete.', { exact: true })).toBeVisible({ timeout: EXPORT_TIMEOUT_MS });
        const pauseAt = await page.evaluate((leadMs) => Date.now() + leadMs, CLOCK_PAUSE_LEAD_MS);
        await page.clock.pauseAt(pauseAt);
        await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
        const pausedAt = await page.evaluate(() => Date.now());
        await first.waitForClose();

        expect(await first.pickerFilename).toMatch(/^Sourdaw_Mixdown_\d+\.wav$/);
        expect(first.pickerCount()).toBe(1);
        expect(first.writableCount()).toBe(1);
        expect(first.closeCount()).toBe(1);
        expect(first.abortCount()).toBe(0);
        expect(first.writeCount()).toBeGreaterThan(0);
        const bytes = await readFile(first.path);
        expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
        expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
        expect(bytes.length).toBeGreaterThan(44);
        first.assertHealthy();

        await dialog.getByRole('button', { name: 'Close', exact: true }).focus();
        await page.keyboard.press('Enter');
        await expect(dialog).toBeHidden();
        await openWithShortcut(page);
        await expectEditableSession(dialog);
        expect(await page.evaluate(() => Date.now())).toBe(pausedAt);

        // Advance beyond the completed session's 2.5 s dismissal deadline while its successor is open.
        await page.clock.runFor(SUCCESS_AUTO_CLOSE_MS + 1);
        expect(await page.evaluate(() => Date.now())).toBe(pausedAt + SUCCESS_AUTO_CLOSE_MS + 1);
        await expectEditableSession(dialog);

        await first.retire();
        second = await installFilePickerCapture(page, testInfo.outputPath('ordinary-auto-close.wav'));
        await page.clock.resume();
        await dialog.getByRole('button', { name: 'Export mixdown', exact: true }).click();
        await expect(dialog.getByText('Export complete.', { exact: true })).toBeVisible({ timeout: EXPORT_TIMEOUT_MS });
        await expect(dialog).toBeHidden({ timeout: 10_000 });
        await second.waitForClose();
        expect(second.pickerCount()).toBe(1);
        expect(second.writableCount()).toBe(1);
        expect(second.closeCount()).toBe(1);
        expect(second.abortCount()).toBe(0);
        expect(second.bytesWritten()).toBeGreaterThan(44);
        second.assertHealthy();
    } finally {
        await second?.dispose();
        await first.dispose();
    }
});
