import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

// Opens the Grinder panel from the inspector: add an Audio track, insert a
// Grinder device through the Add-device menu, then click the device
// card to expand its panel (path mirrored from devicePanels.spec.ts).
async function openGrinderPanel(page: import('@playwright/test').Page): Promise<void> {
    const addAudioButton = page.locator('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record or import' });
    await addAudioButton.waitFor({ state: 'visible' });
    await addAudioButton.click();

    const addDeviceButton = page.getByLabel('Add device');
    await expect(addDeviceButton).toBeVisible();
    await addDeviceButton.click();

    const grinderItem = page.getByRole('menuitem', { name: /Grinder/i });
    await grinderItem.waitFor({ state: 'visible' });
    await grinderItem.click();

    const grinderBypass = page.getByRole('button', { name: 'Bypass Grinder' });
    await expect(grinderBypass).toBeVisible();

    const inspector = page.getByRole('complementary', { name: 'Inspector panel', exact: true });
    const grinderCard = inspector.getByText('Grinder', { exact: true });
    await grinderCard.click();

    const closePanel = page.getByRole('button', { name: 'Close Grinder' });
    await expect(closePanel).toBeVisible({ timeout: 10_000 });
}

// Grinder preset search depth. The search input (aria-label="Search Grinder
// presets", GrinderPanel.tsx BrowserRail) is only value-round-tripped in
// devicePanels.spec.ts — no E2E asserts the preset list actually narrows and
// restores.
test.describe('Grinder preset search — filtering narrows the preset list', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await openGrinderPanel(page);
    });

    test('a narrow query drops the shown count to its matches and clearing restores the list', async ({ page }) => {
        const presetSearch = page.getByLabel('Search Grinder presets');
        await expect(presetSearch).toBeVisible({ timeout: 10_000 });

        // Preset entry buttons live in the BrowserRail aside; the rail also
        // renders a computed "N shown" readout next to the category label.
        const shownReadout = page.getByText(/^[0-9]+ shown$/);
        await expect(shownReadout).toBeVisible({ timeout: 10_000 });

        // Baseline: every factory preset is listed.
        const before = await shownReadout.textContent();
        const beforeCount = Number.parseInt(before ?? '0', 10);
        expect(beforeCount).toBeGreaterThanOrEqual(2);

        // "metal" matches a single factory preset — Modern Metal (name and
        // category both contain it, and no other preset does).
        await presetSearch.fill('metal');
        await expect(shownReadout).toHaveText('1 shown');
        // Preset buttons expose name + category + amp label as their accessible
        // name and the amp lineup below also sells a "Clean Twin" — so scope to
        // the preset entry buttons (grinder-window class; amp rows don't carry
        // it) and match on the preset-name substring.
        const presetButtons = page.locator('aside button.grinder-window');
        await expect(presetButtons.filter({ hasText: 'Modern Metal' })).toBeVisible();
        await expect(presetButtons.filter({ hasText: 'Clean Twin' })).toHaveCount(0);

        // Clearing the query restores the full list.
        await presetSearch.fill('');
        await expect(shownReadout).toHaveText(`${beforeCount} shown`);
        await expect(presetButtons.filter({ hasText: 'Clean Twin' })).toBeVisible();
    });

    test('preset cards and amp controls use available panel width', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const presets = page.getByRole('complementary', { name: 'Grinder presets' });
        const cards = presets.locator('button.grinder-window');
        const first = await cards.nth(0).boundingBox();
        const second = await cards.nth(1).boundingBox();
        if (!first || !second) {
            throw new Error('Preset cards have no layout');
        }
        expect(Math.abs(first.y - second.y)).toBeLessThan(2);
        const categoryGap = await cards.first().evaluate((card) => {
            const spans = Array.from(card.querySelectorAll('div > span'));
            const name = spans.at(0)?.getBoundingClientRect();
            const category = spans.at(1)?.getBoundingClientRect();
            if (!name || !category) {
                throw new Error('Preset name or category missing');
            }
            return category.left - name.right;
        });
        expect(categoryGap).toBeLessThan(32);
        const visibleCards = await cards.evaluateAll(
            (elements) =>
                elements.filter((element) => {
                    const rect = element.getBoundingClientRect();
                    const panel = element.closest('[aria-label="Grinder controls"]')?.getBoundingClientRect();
                    return panel && rect.top >= panel.top && rect.bottom <= panel.bottom;
                }).length
        );
        expect(visibleCards).toBeGreaterThan(4);
        await cards.filter({ hasText: 'Clean Twin' }).click();
        await page
            .getByRole('group', { name: 'Grinder sections' })
            .getByRole('button', { name: 'Amp', exact: true })
            .click();
        const dialog = page.getByRole('dialog', { name: 'Grinder', exact: true });
        const controls = dialog.getByRole('region', { name: 'Grinder controls' });
        for (const viewport of [
            { width: 1280, height: 800 },
            { width: 1680, height: 1020 },
        ]) {
            await page.setViewportSize(viewport);
            if (viewport.width === 1680) {
                await dialog.getByRole('separator', { name: 'Resize Grinder width' }).press('End');
                const widened = await dialog.boundingBox();
                if (!widened) {
                    throw new Error('Grinder dialog has no layout');
                }
                expect(widened.width).toBeGreaterThan(1200);
            }
            const clean = await dialog.getByRole('button', { name: 'Clean', exact: true }).boundingBox();
            const crunch = await dialog.getByRole('button', { name: 'Crunch', exact: true }).boundingBox();
            const lead = await dialog.getByRole('button', { name: 'Lead', exact: true }).boundingBox();
            if (!clean || !crunch || !lead) {
                throw new Error('Voice controls have no layout');
            }
            expect(Math.abs(clean.y - crunch.y)).toBeLessThan(2);
            expect(Math.abs(clean.y - lead.y)).toBeLessThan(2);
            const solidState = dialog.getByRole('button', { name: 'solid-state', exact: true });
            const lineCount = await solidState.evaluate((element) => {
                const range = document.createRange();
                range.selectNodeContents(element);
                return new Set(
                    Array.from(range.getClientRects())
                        .filter((rect) => rect.width > 0)
                        .map((rect) => Math.round(rect.top))
                ).size;
            });
            expect(lineCount).toBe(1);
            const lineup = await dialog.getByText('Amp lineup', { exact: true }).boundingBox();
            const firstAmp = await dialog.getByRole('button', { name: /Clean Twin/ }).boundingBox();
            const controlsBox = await controls.boundingBox();
            const voice = await dialog.getByText('Voice switches', { exact: true }).boundingBox();
            if (!lineup || !firstAmp || !controlsBox || !voice) {
                throw new Error('Amp layout missing');
            }
            expect(firstAmp.y + firstAmp.height).toBeLessThanOrEqual(
                Math.min(controlsBox.y + controlsBox.height, viewport.height)
            );
            expect(Math.abs(lineup.y - voice.y)).toBeLessThan(40);
        }
        await page.setViewportSize({ width: 960, height: 640 });
        const stackedLineup = await dialog.getByText('Amp lineup', { exact: true }).boundingBox();
        const stackedVoice = await dialog.getByText('Voice switches', { exact: true }).boundingBox();
        if (!stackedLineup || !stackedVoice) {
            throw new Error('Intermediate amp layout missing');
        }
        expect(stackedLineup.y).toBeGreaterThan(stackedVoice.y);
        await dialog.getByRole('separator', { name: 'Resize Grinder width' }).press('Home');
        await dialog.getByRole('separator', { name: 'Resize Grinder height' }).press('Home');
        const floor = await dialog.boundingBox();
        if (!floor) {
            throw new Error('Grinder dialog has no layout');
        }
        expect(floor.width).toBe(320);
        expect(floor.height).toBe(160);
        const dimensions = await controls.evaluate((element) => ({
            scrollWidth: element.scrollWidth,
            clientWidth: element.clientWidth,
        }));
        expect(dimensions.scrollWidth).toBe(dimensions.clientWidth);
        await dialog.getByRole('button', { name: 'Focus Grinder controls' }).focus();
        await page.keyboard.press('Enter');
        await page.keyboard.press('End');
        const scroll = await controls.evaluate((element) => ({
            scrollTop: element.scrollTop,
            lowerLimit: element.scrollHeight - element.clientHeight,
        }));
        expect(scroll.lowerLimit).toBeGreaterThan(0);
        expect(Math.abs(scroll.scrollTop - scroll.lowerLimit)).toBeLessThanOrEqual(1);
        await page.keyboard.press('Home');
        expect(await controls.evaluate((element) => element.scrollTop)).toBe(0);
        const ampControl = dialog.getByRole('button', { name: 'Clean', exact: true });
        for (let i = 0; i < 100 && !(await ampControl.evaluate((element) => element === document.activeElement)); i++) {
            await page.keyboard.press('Tab');
        }
        await expect(ampControl).toBeFocused();
        await expect(ampControl).toBeVisible();
        await expect(ampControl).toBeInViewport({ ratio: 1 });
    });

    test('named sections preserve an edited tone through navigation and reopen', async ({ page }) => {
        const sections = page.getByRole('group', { name: 'Grinder sections' });
        const gain = page.getByRole('slider', { name: 'Gain', exact: true });
        await expect(gain).toHaveAttribute('aria-valuenow', '5');
        const original = Number(await gain.getAttribute('aria-valuenow'));
        await gain.focus();
        await gain.press('ArrowRight');
        await expect.poll(async () => Number(await gain.getAttribute('aria-valuenow'))).toBeGreaterThan(original);
        const edited = await gain.getAttribute('aria-valuenow');
        if (edited === null) {
            throw new Error('Gain has no value');
        }
        for (const name of ['Presets', 'Amp', 'Pedals', 'Cabinet', 'Neural', 'Power & Gate']) {
            await sections.getByRole('button', { name, exact: true }).click();
            await expect(gain).toHaveAttribute('aria-valuenow', edited);
        }
        const closePanel = page.getByRole('button', { name: 'Close Grinder', exact: true });
        await closePanel.click();
        await expect(closePanel).not.toBeVisible();
        await page
            .getByRole('complementary', { name: 'Inspector panel', exact: true })
            .getByText('Grinder', { exact: true })
            .click();
        await expect(gain).toHaveAttribute('aria-valuenow', edited);
    });
});
