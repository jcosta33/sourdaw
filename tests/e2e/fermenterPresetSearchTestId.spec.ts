import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

test.describe('Fermenter preset search', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Fermenter' });
    });

    test('reese keeps Rye Reese, hides Blank Dough, and clear restores both', async ({ page }) => {
        const panel = page.locator('.fermenter-faceplate');
        const search = panel.getByPlaceholder('Search presets…');
        const ryeReese = panel.getByRole('button', { name: 'Rye Reese', exact: true });
        const blankDough = panel.getByRole('button', { name: 'Blank Dough', exact: true });

        // The key is in the window's title row, outside the panel's own element.
        await page
            .getByRole('dialog', { name: 'Fermenter', exact: true })
            .getByRole('button', { name: 'Presets', exact: true })
            .click();
        await expect(blankDough).toBeVisible();
        await expect(ryeReese).toBeVisible();

        await search.fill('reese');
        await expect(panel.getByText('1 presets', { exact: true })).toBeVisible();
        await expect(ryeReese).toBeVisible();
        await expect(blankDough).toHaveCount(0);

        await search.fill('');
        await expect(blankDough).toBeVisible();
        await expect(ryeReese).toBeVisible();
    });

    test('an Escape during a text composition leaves the list open, and the next one closes it', async ({ page }) => {
        const dialog = page.getByRole('dialog', { name: 'Fermenter', exact: true });
        const presetsKey = dialog.getByRole('button', { name: 'Presets', exact: true });
        const search = dialog.getByPlaceholder('Search presets…');
        await presetsKey.click();
        await search.focus();
        await search.evaluate((input) => {
            input.addEventListener('keydown', (event) => {
                if (event instanceof KeyboardEvent && event.key === 'Escape') {
                    input.setAttribute('data-escape-composing', String(event.isComposing));
                }
            });
        });

        const inputMethod = await page.context().newCDPSession(page);
        await inputMethod.send('Input.imeSetComposition', { text: 'ね', selectionStart: 1, selectionEnd: 1 });
        await page.keyboard.press('Escape');

        await expect(search).toHaveAttribute('data-escape-composing', 'true');
        await expect(dialog).toBeVisible();
        await expect(presetsKey).toHaveAttribute('aria-expanded', 'true');
        await expect(search).toBeFocused();

        // The input method drops its composition, as it does on that Escape.
        await inputMethod.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
        await page.keyboard.press('Escape');

        await expect(search).toHaveAttribute('data-escape-composing', 'false');
        await expect(presetsKey).toHaveAttribute('aria-expanded', 'false');
        await expect(dialog).toBeVisible();
    });
});
