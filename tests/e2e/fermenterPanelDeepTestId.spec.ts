import { test, expect } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

async function openFermenter(page: import('@playwright/test').Page): Promise<void> {
    const search = page.getByTestId('browser-search');
    if (!(await search.isVisible().catch(() => false))) {
        await page.getByTestId('toggle-browser').click();
    }
    await expect(search).toBeVisible();
    await search.fill('fermenter');
    // The Fermenter card must be reachable; if it is not, the panel-open
    // contract is broken and the test must fail rather than silently skip.
    const card = page.getByRole('button', { name: /^Fermenter/i }).first();
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.click();
    // Panel-mounted contract: the Close control appears once FermenterPanel
    // has rendered, so wait on it instead of a fixed delay.
    await expect(page.getByRole('button', { name: /Close Fermenter/i }).first()).toBeVisible({ timeout: 15_000 });
}

test.describe('Fermenter panel deep — knobs, macros', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Fermenter Brightness macro responds to keyboard at both bounds', async ({ page }) => {
        await openFermenter(page);

        const level = page.locator('.fermenter-faceplate').getByRole('slider', { name: 'Level', exact: true });
        await expect(level).toHaveAttribute('aria-valuenow', '0.8');
        await level.scrollIntoViewIfNeeded();
        await level.press('ArrowUp');
        await expect(level).toHaveAttribute('aria-valuenow', '0.81');

        const brightness = page
            .getByRole('dialog', { name: 'Fermenter', exact: true })
            .getByRole('slider', { name: 'Brightness', exact: true });
        await expect(brightness).toBeVisible();
        await brightness.focus();
        await page.keyboard.press('End');
        await expect(brightness).toHaveAttribute('aria-valuenow', '1');
        await page.keyboard.press('Home');
        await expect(brightness).toHaveAttribute('aria-valuenow', '0');
        await page.keyboard.press('ArrowUp');
        await expect(brightness).toHaveAttribute('aria-valuenow', '0.01');

        const panel = page.locator('.fermenter-faceplate');
        // Before the switch the Oscillator tab owns the tabpanel: its Level
        // slider is present and the Effects chip is not rendered at all.
        await expect(panel.getByRole('slider', { name: 'Level', exact: true })).toBeVisible();
        await expect(panel.getByRole('button', { name: 'Dist', exact: true })).toHaveCount(0);
        await panel.getByRole('tab', { name: 'Effects', exact: true }).click();
        await expect(panel.getByRole('button', { name: 'Dist', exact: true })).toHaveAttribute('aria-pressed', 'true');
        // After the switch the Oscillator content is gone, not merely hidden.
        await expect(panel.getByRole('slider', { name: 'Level', exact: true })).toHaveCount(0);
    });

    test('Fermenter keeps patch actions and keyboard section tabs in view at the host floor', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await openFermenter(page);

        const dialog = page.getByRole('dialog', { name: 'Fermenter', exact: true });
        await dialog.getByLabel('Resize Fermenter width', { exact: true }).press('Home');
        await dialog.getByLabel('Resize Fermenter height', { exact: true }).press('Home');
        await expect
            .poll(() =>
                dialog.evaluate((element) => {
                    const { width, height } = element.getBoundingClientRect();
                    return [Math.round(width), Math.round(height)];
                })
            )
            .toEqual([320, 160]);

        for (const name of ['Show patch A', 'Show patch B', 'Presets']) {
            await expect(dialog.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
        }
        const tablist = dialog.getByRole('tablist', { name: 'Fermenter sections' });
        for (const name of ['Oscillator', 'Filter', 'Envelopes', 'Modulation', 'Effects']) {
            await expect(tablist.getByRole('tab', { name, exact: true })).toBeInViewport({ ratio: 1 });
        }

        const oscillator = tablist.getByRole('tab', { name: 'Oscillator', exact: true });
        const filter = tablist.getByRole('tab', { name: 'Filter', exact: true });
        const expectFilterSelected = async (): Promise<void> => {
            const filterPanel = page.getByRole('tabpanel', { name: 'Filter', exact: true });
            await expect(filter).toHaveAttribute('aria-selected', 'true');
            await expect(filterPanel).toBeVisible();
            await expect(filter).toHaveAttribute('id', /.+/);
            await expect(filter).toHaveAttribute('aria-controls', (await filterPanel.getAttribute('id')) ?? '');
            await expect(filterPanel).toHaveAttribute('id', /.+/);
            await expect(filterPanel).toHaveAttribute('aria-labelledby', (await filter.getAttribute('id')) ?? '');
        };

        await expect(oscillator).toHaveAttribute('aria-selected', 'true');
        await oscillator.focus();
        await page.keyboard.press('ArrowRight');
        await expect(filter).toBeFocused();
        await page.keyboard.press('Enter');
        await expectFilterSelected();

        await oscillator.click();
        await expect(oscillator).toHaveAttribute('aria-selected', 'true');
        await oscillator.focus();
        await page.keyboard.press('ArrowRight');
        await expect(filter).toBeFocused();
        await page.keyboard.press('Space');
        await expectFilterSelected();

        const spectrum = tablist.getByRole('tab', { name: 'Spectrum', exact: true });
        await page.keyboard.press('End');
        await expect(spectrum).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(spectrum).toHaveAttribute('aria-selected', 'true');
        await expect(spectrum).toBeInViewport({ ratio: 1 });
        const spectrumPanel = dialog.getByRole('tabpanel', { name: 'Spectrum', exact: true });
        await expect(spectrumPanel).toBeVisible();
        await expect(spectrumPanel.getByRole('img', { name: 'Spectrum analyzer', exact: true })).toBeVisible();

        const search = dialog.getByRole('textbox', { name: 'Search presets', exact: true });
        await dialog.getByRole('button', { name: 'Presets', exact: true }).click();
        await expect(dialog.getByRole('complementary', { name: 'Preset bench', exact: true })).toBeFocused();
        await expect(search).toBeInViewport({ ratio: 1 });
        await page.keyboard.press('Tab');
        await expect(search).toBeFocused();
    });

    test('Fermenter peer regions align at desktop width and stack on narrow layouts', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await open_browser_instrument({ page, instrument: 'Fermenter' });

        const dialog = page.getByRole('dialog', { name: 'Fermenter', exact: true });
        const inspector = dialog.getByRole('region', { name: 'Fermenter inspector', exact: true });
        const presets = dialog.getByRole('complementary', { name: 'Preset bench', exact: true });
        const macros = dialog.getByRole('complementary', { name: 'Macro rig', exact: true });
        const bounds = async () =>
            Promise.all(
                [inspector, presets, macros].map((region) =>
                    region.evaluate((element) => {
                        const rect = element.getBoundingClientRect();
                        return {
                            top: Math.round(rect.top),
                            bottom: Math.round(rect.bottom),
                            left: Math.round(rect.left),
                        };
                    })
                )
            );

        const desktop = await bounds();
        expect(new Set(desktop.map(({ top }) => top)).size).toBe(1);
        expect(new Set(desktop.map(({ bottom }) => bottom)).size).toBe(1);
        expect(new Set(desktop.map(({ left }) => left)).size).toBe(3);

        await presets.getByPlaceholder('Search presets…').fill('no matching preset');
        await expect(presets.getByText('No presets found', { exact: true })).toBeVisible();
        const emptyPresetState = await bounds();
        expect(new Set(emptyPresetState.map(({ top }) => top)).size).toBe(1);
        expect(new Set(emptyPresetState.map(({ bottom }) => bottom)).size).toBe(1);

        await dialog.getByLabel('Resize Fermenter width', { exact: true }).press('Home');
        const narrow = await bounds();
        expect(new Set(narrow.map(({ left }) => left)).size).toBe(1);
        expect(narrow[0].bottom).toBeLessThanOrEqual(narrow[1].top);
        expect(narrow[1].bottom).toBeLessThanOrEqual(narrow[2].top);
    });

    test('Fermenter panel close button hides the panel', async ({ page }) => {
        await openFermenter(page);

        const close = page.getByRole('button', { name: /Close Fermenter/i }).first();
        await close.click();
        // Closing unmounts the panel: the Close control is gone (a real
        // visibility flip, not a static toBeVisible on an always-present node).
        await expect(close).toHaveCount(0);
    });

    test('Fermenter Macro combobox holds a value', async ({ page }) => {
        await openFermenter(page);

        // The Macro rig combobox is always present in the mounted Fermenter
        // panel; assert it holds a value rather than its mere existence.
        const macro = page.getByRole('combobox', { name: 'Macro' });
        await expect(macro).toBeVisible({ timeout: 5000 });
        const value = await macro.inputValue();
        expect(value.length).toBeGreaterThan(0);
    });
});
