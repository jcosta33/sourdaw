import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

test.describe('Toaster per-pad Tone isolation', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Toaster' });
    });

    test('Kick Tone step does not change Snare Tone and survives reselect', async ({ page }) => {
        const kick = page.getByRole('button', { name: 'Trigger Kick', exact: true });
        const snare = page.getByRole('button', { name: 'Trigger Snare', exact: true });
        const tone = page.getByRole('slider', { name: 'Tone', exact: true });

        await expect(kick).toHaveAttribute('aria-pressed', 'true');
        await expect(tone).toHaveAttribute('aria-valuenow', '0.5');

        await tone.focus();
        await page.keyboard.press('ArrowUp');
        await expect(tone).toHaveAttribute('aria-valuenow', '0.51');

        await snare.click();
        await expect(snare).toHaveAttribute('aria-pressed', 'true');
        await expect(kick).toHaveAttribute('aria-pressed', 'false');
        await expect(tone).toHaveAttribute('aria-valuenow', '0.5');

        await kick.click();
        await expect(kick).toHaveAttribute('aria-pressed', 'true');
        await expect(tone).toHaveAttribute('aria-valuenow', '0.51');
    });
});

test('Rye 909 capabilities follow pad selection and preserve values', async ({ page }) => {
    test.setTimeout(120000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Toaster' });
    await page.getByRole('button', { name: 'Kits', exact: true }).click();
    await page.getByRole('button', { name: 'Load kit Rye 909', exact: true }).click();
    const tone = page.getByRole('slider', { name: 'Tone', exact: true });
    const hit = page.getByRole('slider', { name: 'Hit', exact: true });
    await page.getByRole('button', { name: 'Trigger Clap', exact: true }).click();
    await expect(tone).toHaveAttribute('aria-disabled', 'true');
    await expect(tone).toHaveAttribute('title', 'Tone is unavailable for this pad sound');
    await expect(tone).toHaveAttribute('aria-valuetext', '50%');
    await tone.focus();
    await expect(page.getByRole('tooltip').getByText('Tone is unavailable for this pad sound')).toBeVisible();
    const clapTone = await tone.getAttribute('aria-valuenow');
    await tone.focus();
    await page.keyboard.press('ArrowUp');
    await expect(tone).toHaveAttribute('aria-valuenow', clapTone!);
    await page.getByRole('button', { name: '16 Levels mode' }).click();
    const target = page.getByRole('combobox', { name: '16 Levels target' });
    await expect(target).toHaveValue('velocity');
    await expect(target.locator('option[value="tune"]')).toBeDisabled();
    await target.selectOption('decay');
    await expect(target).toHaveValue('decay');
    await page.getByRole('button', { name: '16 Levels mode' }).click();
    await page.getByRole('button', { name: 'Trigger CH', exact: true }).click();
    await expect(hit).toHaveAttribute('aria-disabled', 'true');
    await expect(tone).not.toHaveAttribute('aria-disabled', 'true');
    await page.getByRole('button', { name: '16 Levels mode' }).click();
    await expect(target).toHaveValue('velocity');
    await expect(target.locator('option[value="decay"]')).toBeDisabled();
    await page.getByRole('button', { name: '16 Levels mode' }).click();
    await page.getByRole('button', { name: 'Trigger Snare', exact: true }).click();
    await expect(tone).not.toHaveAttribute('aria-disabled', 'true');
    const original = Number(await tone.getAttribute('aria-valuenow'));
    await tone.focus();
    await page.keyboard.press('ArrowUp');
    await expect(tone).toHaveAttribute('aria-valuenow', String(original + 0.01));
    await page.getByRole('button', { name: '16 Levels mode' }).click();
    await expect(target).toHaveValue('decay');
    await target.selectOption('tune');
    await expect(target).toHaveValue('tune');
    await page.getByRole('button', { name: 'Trigger level 16 (24.0st) of Snare' }).click();
    await page.getByRole('button', { name: '16 Levels mode' }).click();
    await page.getByRole('button', { name: 'Trigger Clap', exact: true }).click();
    await expect(tone).toHaveAttribute('aria-valuenow', clapTone!);
});

test('16 Levels performance keeps authored Hit and Bright values through Repeat and exit', async ({ page }) => {
    test.setTimeout(120000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Toaster' });
    await page.getByRole('button', { name: 'Pad', exact: true }).click();
    const hit = page.getByRole('slider', { name: 'Hit', exact: true });
    const bright = page.getByRole('slider', { name: 'Bright', exact: true });
    const initialHit = await hit.getAttribute('aria-valuenow');
    const initialBright = await bright.getAttribute('aria-valuenow');
    await hit.focus();
    await page.keyboard.press('ArrowUp');
    await bright.focus();
    await page.keyboard.press('ArrowDown');
    const authoredHit = await hit.getAttribute('aria-valuenow');
    const authoredBright = await bright.getAttribute('aria-valuenow');
    if (authoredHit === null || authoredBright === null) {
        throw new Error('Expected authored pad values');
    }
    expect(authoredHit).not.toBe(initialHit);
    expect(authoredBright).not.toBe(initialBright);
    await page.getByRole('button', { name: '16 Levels mode' }).click();
    const target = page.getByRole('combobox', { name: '16 Levels target' });
    await target.selectOption('decay');
    await page.getByTestId('toaster-pad-0').click();
    await expect(hit).toHaveAttribute('aria-valuenow', authoredHit);
    await page.getByRole('button', { name: 'Note repeat mode' }).click();
    await target.selectOption('filter');
    const pad = page.getByTestId('toaster-pad-0');
    await pad.dispatchEvent('mousedown', { button: 0 });
    await expect(bright).toHaveAttribute('aria-valuenow', authoredBright);
    await page.getByRole('button', { name: '16 Levels mode' }).click();
    await pad.dispatchEvent('mouseup', { button: 0 });
    await expect(hit).toHaveAttribute('aria-valuenow', authoredHit);
    await expect(bright).toHaveAttribute('aria-valuenow', authoredBright);
});
