import { type Page } from '@playwright/test';

import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import { pianoRollTool, withPianoRollZoomSlider } from './helpers/pianoRollToolbar';
import { expectNewMidiClip } from './helpers/timelineClips';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function focusWorkspace(page: Page): Promise<void> {
    await page.locator('#main-content').click();
}

async function addMidiTrack(page: Page): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    const input = page.getByPlaceholder('Type a command...', { exact: true });
    await expect(input).toBeVisible();
    await input.fill('Add MIDI Track');
    await page.getByRole('option', { name: 'Add MIDI Track' }).click();
    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    await expect(trackList).toBeVisible();
    await expect.poll(() => trackList.getByRole('row').count()).toBeGreaterThan(0);
}

async function stampEligibleGrooveClip(page: Page): Promise<void> {
    await addMidiTrack(page);
    const canvas = page.getByLabel('Timeline editor surface');
    await expect(canvas).toBeVisible();
    await canvas.click({ button: 'right', position: { x: 300, y: 30 } });
    await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();
    await expectNewMidiClip(page, 'MIDI 1');
    await canvas.dblclick({ position: { x: 300, y: 30 } });
    const pianoRoll = page.getByLabel('Piano roll editor');
    await expect(pianoRoll).toBeVisible();

    await withPianoRollZoomSlider(page, 'Horizontal zoom', (zoom) =>
        expect(zoom).toHaveAttribute('aria-valuenow', '100')
    );
    const paint = pianoRollTool(page, 'Paint');
    await expect(paint).not.toHaveAttribute('aria-checked', 'true');
    await paint.click();
    await expect(paint).toHaveAttribute('aria-checked', 'true');

    const noteCount = page.getByLabel(/notes? in /i);
    await expect(noteCount).toHaveText('0 notes');
    // x = 40 × (k + 0.25) at 100% zoom lands on beats 1.25, 2.25, 3.25 — on
    // the 0.25 stamp grid but off every 0.5-beat extraction slot, so 1/8
    // cannot extract Straight.
    for (const x of [50, 90, 130]) {
        await pianoRoll.click({ position: { x, y: 130 } });
    }
    await expect(noteCount).toHaveText('3 notes');
    await page.getByRole('button', { name: 'Toggle bottom dock' }).click();
    await expect(page.getByLabel('Piano roll editor')).toHaveCount(0);
}

async function openYeastPanel(page: Page): Promise<void> {
    const browser = page.getByRole('complementary', { name: 'Browser panel' });
    await expect(browser).toBeVisible();
    await browser.getByRole('tab', { name: 'Effects', exact: true }).click();
    await browser.getByRole('button', { name: 'MIDI Effects' }).click();
    await browser.getByRole('button', { name: 'Yeast' }).click();
    await expect(page.getByRole('button', { name: 'Close Yeast' })).toBeVisible();
}

async function expandGrooveProcessor(page: Page): Promise<void> {
    const panel = page.getByRole('region', { name: 'Yeast rack panel' });
    await panel.getByRole('button', { name: 'Rack', exact: true }).click();
    await panel.getByRole('button', { name: '+ Groove', exact: true }).click();
    await panel.getByRole('button', { name: 'Inspect Groove', exact: true }).press('Enter');
    await expect(page.getByRole('combobox', { name: 'Groove template' })).toBeVisible();
}

async function grooveTemplateOptions(page: Page): Promise<string[]> {
    return page.getByRole('combobox', { name: 'Groove template' }).locator('option').allTextContents();
}

test.describe('Yeast groove extraction — preview and commit', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await focusWorkspace(page);
        await stampEligibleGrooveClip(page);
        await openYeastPanel(page);
        await expandGrooveProcessor(page);
    });

    test('previewing a stamped clip at 1/8 commits a new template', async ({ page }) => {
        const before = await grooveTemplateOptions(page);

        await page.getByRole('combobox', { name: 'Groove extraction subdivision' }).selectOption('1/8');
        const clipSelect = page.getByRole('combobox', { name: 'MIDI clip for groove extraction' });
        const clipLabel = (await clipSelect.locator('option').allTextContents()).find((text) =>
            /new midi clip/i.test(text)
        );
        if (clipLabel === undefined) {
            throw new Error('Groove extraction clip list has no New midi clip option');
        }
        await clipSelect.selectOption({ label: clipLabel });
        await page.getByRole('button', { name: 'Preview groove' }).click();

        const status = page
            .getByLabel('Extract groove from MIDI clip')
            .locator('xpath=ancestor::div[1]')
            .locator('[role="status"]');
        await expect(status).toHaveText(/Previewing/);
        await expect(page.getByRole('button', { name: 'Save groove' })).toBeVisible();

        await page.getByRole('button', { name: 'Save groove' }).click();
        await expect(page.getByRole('button', { name: 'Save groove' })).toHaveCount(0);
        const after = await grooveTemplateOptions(page);
        expect(after.filter((text) => !before.includes(text))).toHaveLength(1);
    });
});
