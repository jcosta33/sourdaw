import { env } from 'node:process';

import { type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace, wait_for_workspace_ready } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';
const BRANCH_NAME = 'Fork playback';

test.use({ viewport: { width: 1600, height: 1000 } });

/** A stereo 16-bit 44.1 kHz sine WAV, matching the issue's imported stereo audio. */
function buildStereoWav(seconds = 2): Buffer {
    const sampleRate = 44_100;
    const channels = 2;
    const frames = Math.floor(sampleRate * seconds);
    const dataSize = frames * channels * 2;
    const buffer = Buffer.alloc(44 + dataSize);
    buffer.write('RIFF', 0);
    buffer.writeUInt32LE(36 + dataSize, 4);
    buffer.write('WAVE', 8);
    buffer.write('fmt ', 12);
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(channels, 22);
    buffer.writeUInt32LE(sampleRate, 24);
    buffer.writeUInt32LE(sampleRate * channels * 2, 28);
    buffer.writeUInt16LE(channels * 2, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write('data', 36);
    buffer.writeUInt32LE(dataSize, 40);
    for (let frame = 0; frame < frames; frame += 1) {
        const value = Math.round(Math.sin((2 * Math.PI * 220 * frame) / sampleRate) * 12_000);
        buffer.writeInt16LE(value, 44 + frame * channels * 2);
        buffer.writeInt16LE(value, 44 + frame * channels * 2 + 2);
    }
    return buffer;
}

async function clipCount(page: Page): Promise<number> {
    return page.evaluate(async (entry) => {
        const { arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
        const tracks = arrangement.trackStore.value?.tracks ?? [];
        return tracks.reduce((count, track) => count + track.clips.length, 0);
    }, ENTRY);
}

async function activeBranchName(page: Page): Promise<string | null> {
    return page.evaluate(async () => {
        const { branchStore }: typeof import('../../src/modules/CrdtDocument/stores') =
            await import('/src/modules/CrdtDocument/stores/index.ts');
        const state = branchStore.value;
        if (!state) {
            return null;
        }
        return state.branches.find((branch) => branch.branchId === state.activeBranchId)?.name ?? null;
    });
}

async function saveProject(page: Page): Promise<boolean> {
    return page.evaluate(async () => {
        const project: typeof import('../../src/modules/Project/useCases') =
            await import('/src/modules/Project/useCases/index.ts');
        return project.saveProject();
    });
}

async function addTrackAndImportStereoWav(page: Page): Promise<void> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+K`);
    const paletteInput = page.getByTestId('command-palette-input');
    await paletteInput.fill('Add Audio Track');
    await page.getByRole('option', { name: 'Add Audio Track' }).waitFor({ state: 'visible' });
    await paletteInput.press('Enter');

    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    await trackList.getByRole('row').first().click({ button: 'right' });
    await page.getByRole('menu').waitFor({ state: 'visible' });
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Import Audio/i }).click();
    const fileChooser = await chooser;
    await fileChooser.setFiles({ name: 'stereo-tone.wav', mimeType: 'audio/wav', buffer: buildStereoWav() });
    await expect.poll(() => clipCount(page)).toBe(1);
}

async function forkCurrentBranch(page: Page): Promise<void> {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+K`);
    const paletteInput = page.getByTestId('command-palette-input');
    await paletteInput.fill('Open Branch Manager');
    await page.getByRole('option', { name: /Open Branch Manager/i }).waitFor({ state: 'visible' });
    await paletteInput.press('Enter');

    const dialog = page.getByRole('dialog', { name: /Branches/i });
    await dialog.waitFor({ state: 'visible' });
    await dialog.getByLabel('New branch name').fill(BRANCH_NAME);
    await dialog.getByRole('button', { name: /^Create branch$/i }).click();
    const forkedLane = dialog.locator('.branches-lane').filter({ hasText: BRANCH_NAME });
    await expect(forkedLane).toHaveAttribute('aria-current', 'true');
    await expect(forkedLane.getByText('You hear this one')).toBeVisible();
    // The dialog clears the name only after `await forkProjectBranch` settles;
    // the aria-current state above is published while that durable transition
    // is still in flight.
    await expect(dialog.getByLabel('New branch name')).toHaveValue('');
    await dialog.getByRole('button', { name: 'Close branch manager' }).click();
}

async function expectAudiblePlayStart(page: Page): Promise<void> {
    await page.getByTestId('transport-play').click();
    await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Pause');

    const peak = await page.evaluate(async (entry) => {
        const { audio }: typeof import('./persistedHydrationEntry') = await import(entry);
        const analyser = audio.getMasterAnalyser();
        const samples = new Float32Array(analyser.fftSize);
        const deadline = performance.now() + 10_000;
        return new Promise<number>((resolve) => {
            const tick = (): void => {
                analyser.getFloatTimeDomainData(samples);
                let peakValue = 0;
                for (const sample of samples) {
                    peakValue = Math.max(peakValue, Math.abs(sample));
                }
                if (peakValue > 0.01 || performance.now() > deadline) {
                    resolve(peakValue);
                    return;
                }
                requestAnimationFrame(tick);
            };
            tick();
        });
    }, ENTRY);

    expect(peak, 'Master output while playing').toBeGreaterThan(0.01);

    await page.getByTestId('transport-stop').click();
    await expect(page.getByTestId('transport-play')).toHaveAttribute('aria-label', 'Play');
}

test('a Branch Manager fork plays its unchanged audio clip before and after reload', async ({ page }) => {
    test.setTimeout(180_000);
    // Reload must reopen the recent project; the default init script clears that
    // pointer on every load, as other reload e2e tests also opt out of.
    await setupWorkspace(page, { clearLocalStorage: false });
    await launch_new_project(page);

    await addTrackAndImportStereoWav(page);
    expect(await saveProject(page)).toBe(true);
    await expectAudiblePlayStart(page);

    await forkCurrentBranch(page);
    await expectAudiblePlayStart(page);

    expect(await saveProject(page)).toBe(true);
    await page.reload();
    await wait_for_workspace_ready(page);
    await expect.poll(() => clipCount(page), { timeout: 30_000 }).toBe(1);
    await expect.poll(() => activeBranchName(page), { timeout: 30_000 }).toBe(BRANCH_NAME);
    await expectAudiblePlayStart(page);
});
