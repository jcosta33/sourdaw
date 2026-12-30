import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_from_template, setupWorkspace } from './e2eUtils';

async function openMixer(page: Page): Promise<void> {
    const dock = page.getByRole('button', { name: 'Mixer: toggle bottom dock', exact: true });
    if ((await dock.getAttribute('aria-pressed')) !== 'true') {
        await dock.click();
    }
    await expect(page.getByRole('region', { name: 'Mixer panel', exact: true })).toBeVisible();
}

test.describe('Mixer mute, pan, snapshot, and master', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_from_template({ page, template_name: 'EDM' });
        await openMixer(page);
    });

    test('muting Kick on the mixer leaves Bass unmuted', async ({ page }) => {
        const mixer = page.getByRole('region', { name: 'Mixer panel', exact: true });
        const kick = mixer.getByRole('row', { name: 'Kick channel', exact: true });
        const bass = mixer.getByRole('row', { name: 'Bass channel', exact: true });

        await expect(kick.getByRole('button', { name: 'Mute', exact: true })).toHaveAttribute('data-active', 'false');
        await expect(bass.getByRole('button', { name: 'Mute', exact: true })).toHaveAttribute('data-active', 'false');

        await kick.getByRole('button', { name: 'Mute', exact: true }).click();
        await expect(kick.getByRole('button', { name: 'Unmute', exact: true })).toHaveAttribute('data-active', 'true');
        await expect(bass.getByRole('button', { name: 'Mute', exact: true })).toHaveAttribute('data-active', 'false');
    });

    test('Kick pan starts centered and steps right', async ({ page }) => {
        const pan = page
            .getByRole('row', { name: 'Kick channel', exact: true })
            .getByRole('slider', { name: 'Kick pan', exact: true });
        await pan.scrollIntoViewIfNeeded();
        await expect(pan).toHaveAttribute('aria-valuenow', '0');
        await pan.focus();
        await page.keyboard.press('ArrowRight');
        await expect(pan).toHaveAttribute('aria-valuenow', '0.5');
    });

    test('saving a mixer snapshot enables recall', async ({ page }) => {
        const options = page.getByRole('button', { name: 'Mixer options', exact: true });
        const recall = page.getByRole('menuitem', { name: 'Recall Snapshot', exact: true });
        await options.click();
        await expect(recall).toBeDisabled();
        await page.getByRole('menuitem', { name: 'Save Snapshot', exact: true }).click();
        await options.click();
        await expect(recall).toBeEnabled();
        await recall.click();
        await expect(page.getByRole('menuitem', { name: 'Snapshot 1', exact: true })).toBeVisible();
    });

    test('master gain starts at 0.8 and steps up', async ({ page }) => {
        const gain = page.getByTestId('master-gain').getByRole('slider', { name: 'Master gain', exact: true });
        await gain.scrollIntoViewIfNeeded();
        await expect(gain).toHaveAttribute('aria-valuenow', '0.8');
        await gain.focus();
        await page.keyboard.press('ArrowRight');
        await expect(gain).toHaveAttribute('aria-valuenow', '0.81');
    });
});
