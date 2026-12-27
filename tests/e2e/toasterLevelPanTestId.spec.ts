import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

test.describe('Toaster Level and Pan knobs', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Toaster' });
        await page.getByRole('button', { name: 'Pad', exact: true }).click();
    });

    test('ArrowUp aligns Kick Level and steps Level and Pan by 0.01', async ({ page }) => {
        await expect(page.getByRole('button', { name: 'Trigger Kick', exact: true })).toHaveAttribute(
            'aria-pressed',
            'true'
        );

        const level = page.getByRole('slider', { name: 'Level', exact: true });
        await expect(level).toHaveAttribute('aria-valuenow', '0.475');
        await level.scrollIntoViewIfNeeded();
        await level.press('ArrowUp');
        await expect(level).toHaveAttribute('aria-valuenow', '0.49');
        await level.press('ArrowUp');
        await expect(level).toHaveAttribute('aria-valuenow', '0.5');

        const pan = page.getByRole('slider', { name: 'Pan', exact: true });
        await expect(pan).toHaveAttribute('aria-valuenow', '0');
        await pan.scrollIntoViewIfNeeded();
        await pan.press('ArrowUp');
        await expect(pan).toHaveAttribute('aria-valuenow', '0.01');
    });
});
