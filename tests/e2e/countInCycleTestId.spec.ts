import { test, expect } from './e2eTest';
import { launch_new_project, open_playback_options, setupWorkspace } from './e2eUtils';

test.describe('Count-in enable/disable — test-id targeted', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('count-in toggle enables and playback options show the bars choice', async ({ page }) => {
        const countIn = page.getByTestId('transport-countin');
        await expect(countIn).toBeVisible({ timeout: 10_000 });
        await countIn.click();
        await expect(countIn).toHaveAttribute('aria-pressed', 'true');

        await open_playback_options(page);
        await expect(page.getByRole('radiogroup', { name: 'Count-in bars' })).toBeVisible({ timeout: 5000 });
    });

    test('count-in bars choice shows 1 bar by default', async ({ page }) => {
        const countIn = page.getByTestId('transport-countin');
        await countIn.click();

        await open_playback_options(page);
        const bars = page.getByRole('radiogroup', { name: 'Count-in bars' });
        await expect(bars.getByRole('radio', { name: '1 bar' })).toBeChecked();
    });

    test('count-in choice offers 1, 2 and 4 bars and checks the chosen one', async ({ page }) => {
        const countIn = page.getByTestId('transport-countin');
        await countIn.click();

        await open_playback_options(page);
        const bars = page.getByRole('radiogroup', { name: 'Count-in bars' });
        await expect(bars.getByRole('radio')).toHaveText(['1 bar', '2', '4']);
        await bars.getByRole('radio', { name: '4' }).click();
        await expect(bars.getByRole('radio', { name: '4' })).toBeChecked();
    });

    test('disabling count-in keeps the bars choice', async ({ page }) => {
        const countIn = page.getByTestId('transport-countin');
        await countIn.click();
        const options = await open_playback_options(page);
        const bars = page.getByRole('radiogroup', { name: 'Count-in bars' });
        await expect(bars).toBeVisible();
        await options.close();

        await countIn.click();
        await open_playback_options(page);
        await expect(bars).toBeVisible();
    });

    test('punch and count-in can be enabled simultaneously', async ({ page }) => {
        const punch = page.getByTestId('transport-punch');
        const countIn = page.getByTestId('transport-countin');

        await punch.click();
        await expect(punch).toHaveAttribute('aria-pressed', 'true');

        await countIn.click();
        await expect(countIn).toHaveAttribute('aria-pressed', 'true');

        // Both enabled.
        await expect(punch).toHaveAttribute('aria-pressed', 'true');
        await expect(countIn).toHaveAttribute('aria-pressed', 'true');
    });
});
