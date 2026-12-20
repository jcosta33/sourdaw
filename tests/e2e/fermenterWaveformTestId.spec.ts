import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

test.describe('Fermenter oscillator waveform', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Fermenter' });
    });

    test('shows the selected layer and model when navigating between tasks', async ({ page }) => {
        const dialog = page.getByRole('dialog', { name: 'Fermenter', exact: true });
        await expect(dialog.getByText('Editing Layer 1', { exact: true })).toBeVisible();
        await expect(dialog.getByText('Base waveform shape · model')).toBeVisible();
        await dialog.getByRole('tab', { name: 'Layers', exact: true }).click();
        await dialog.getByRole('button', { name: 'Increase layer count' }).click();
        const layer2 = dialog.getByRole('button', { name: /^Layer 2/u });
        await layer2.click();
        await expect(layer2).toHaveAttribute('aria-pressed', 'true');
        await dialog.getByRole('tab', { name: 'Oscillator', exact: true }).click();
        await expect(dialog.getByText('Editing Layer 2', { exact: true })).toBeVisible();
        await dialog.getByRole('tab', { name: 'Layers', exact: true }).click();
        await dialog.getByRole('button', { name: 'Decrease layer count' }).click();
        await expect(dialog.getByRole('button', { name: /^Layer 2/u })).toHaveCount(0);
        await dialog.getByRole('button', { name: /^Layer 1/u }).click();
        await expect(dialog.getByRole('button', { name: /^Layer 1/u })).toHaveAttribute('aria-pressed', 'true');
        await dialog.getByRole('tab', { name: 'Oscillator', exact: true }).click();
        await expect(dialog.getByText('Editing Layer 1', { exact: true })).toBeVisible();
        await dialog
            .getByRole('group', { name: 'Oscillator engine' })
            .getByRole('button', { name: 'FM', exact: true })
            .click();
        await expect(dialog.getByText('No base waveform model for this engine.')).toBeVisible();
    });

    test('Sine latches and releases default Saw', async ({ page }) => {
        const waveformRow = page
            .locator('.fermenter-faceplate')
            .getByRole('button', { name: 'Triangle', exact: true })
            .locator('xpath=..');
        const saw = waveformRow.getByRole('button', { name: 'Saw', exact: true });
        const sine = waveformRow.getByRole('button', { name: 'Sine', exact: true });

        await expect(saw).toHaveAttribute('aria-pressed', 'true');
        await expect(sine).not.toHaveAttribute('aria-pressed', 'true');

        await sine.dispatchEvent('click');

        await expect(sine).toHaveAttribute('aria-pressed', 'true');
        await expect(saw).not.toHaveAttribute('aria-pressed', 'true');
    });
});
