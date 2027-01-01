import { expect, test } from './e2eTest';
import { launch_from_template, setupWorkspace } from './e2eUtils';

test.describe('Inspector track pan — keyboard response', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_from_template({ page, template_name: /EDM/i });
    });

    test('track pan readout responds to ArrowRight', async ({ page }) => {
        const trackList = page.getByRole('grid', { name: /Track list/i }).first();
        await trackList
            .getByRole('row')
            .first()
            .click({ position: { x: 8, y: 8 } });

        const pan = page.getByTestId('inspector-track-pan').getByRole('spinbutton');
        await expect(pan).toBeVisible({ timeout: 10_000 });
        await pan.focus();
        const before = Number(await pan.getAttribute('aria-valuenow'));
        await page.keyboard.press('ArrowRight');
        await expect.poll(async () => Number(await pan.getAttribute('aria-valuenow'))).toBeGreaterThan(before);
    });
});
