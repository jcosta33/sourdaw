import { test, expect } from './e2eTest';
import { launch_new_project, open_playback_options, setupWorkspace } from './e2eUtils';

test.describe('Punch recording & count-in — test-id targeted', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('punch in/out toggle round-trips aria-pressed via test ID', async ({ page }) => {
        const punch = page.getByTestId('transport-punch');
        await expect(punch).toBeVisible({ timeout: 10_000 });
        await expect(punch).toHaveAttribute('aria-pressed', 'false');

        await punch.click();
        await expect(punch).toHaveAttribute('aria-pressed', 'true');

        await punch.click();
        await expect(punch).toHaveAttribute('aria-pressed', 'false');
    });

    test('count-in toggle enables and playback options show the bars choice via test ID', async ({ page }) => {
        const countIn = page.getByTestId('transport-countin');
        await expect(countIn).toBeVisible({ timeout: 10_000 });
        await expect(countIn).toHaveAttribute('aria-pressed', 'false');

        await countIn.click();
        await expect(countIn).toHaveAttribute('aria-pressed', 'true');

        await open_playback_options(page);
        const bars = page.getByRole('radiogroup', { name: 'Count-in bars' });
        await expect(bars).toBeVisible({ timeout: 5000 });

        // Default is 1 bar.
        await expect(bars.getByRole('radio', { name: '1 bar' })).toBeChecked();
    });

    test('disabling count-in keeps the chosen bar count', async ({ page }) => {
        const countIn = page.getByTestId('transport-countin');
        await countIn.click();

        const options = await open_playback_options(page);
        const bars = page.getByRole('radiogroup', { name: 'Count-in bars' });
        await bars.getByRole('radio', { name: '2' }).click();
        await options.close();

        // Disable count-in.
        await countIn.click();
        await open_playback_options(page);

        await expect(bars.getByRole('radio', { name: '2' })).toBeChecked();
    });
});
