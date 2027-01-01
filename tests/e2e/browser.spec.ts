import { type Locator } from '@playwright/test';

import { test, expect } from './e2eTest';
import { launch_new_project, open_browser_macros, open_browser_project_settings, setupWorkspace } from './e2eUtils';

const GEOMETRY_TOLERANCE = 0.5;

type ContentBox = { left: number; width: number };

function expectContentBox(actual: ContentBox, expected: ContentBox, label: string): void {
    expect(Math.abs(actual.left - expected.left), `${label} left edge`).toBeLessThanOrEqual(GEOMETRY_TOLERANCE);
    expect(Math.abs(actual.width - expected.width), `${label} width`).toBeLessThanOrEqual(GEOMETRY_TOLERANCE);
}

async function contentBoxOf(locator: Locator, panelLeft: number): Promise<ContentBox> {
    return locator.evaluate((element, leftOfPanel) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        const paddingLeft = Number.parseFloat(style.paddingLeft);
        const paddingRight = Number.parseFloat(style.paddingRight);
        return {
            left: rect.left + paddingLeft - leftOfPanel,
            width: rect.width - paddingLeft - paddingRight,
        };
    }, panelLeft);
}

async function expectPressedInSearchCard(card: Locator, panelLeft: number, label: string): Promise<void> {
    const box = await card.evaluate((element, leftOfPanel) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return {
            left: rect.left - leftOfPanel,
            width: rect.width,
            height: rect.height,
            paddingLeft: Number.parseFloat(style.paddingLeft),
            paddingRight: Number.parseFloat(style.paddingRight),
        };
    }, panelLeft);
    expectContentBox({ left: box.left, width: box.width }, { left: 10, width: 201 }, `${label} box`);
    expect(Math.abs(box.height - 58), `${label} height`).toBeLessThanOrEqual(GEOMETRY_TOLERANCE);
    expect(Math.abs(box.paddingLeft - 12), `${label} left padding`).toBeLessThanOrEqual(GEOMETRY_TOLERANCE);
    expect(Math.abs(box.paddingRight - 8), `${label} right padding`).toBeLessThanOrEqual(GEOMETRY_TOLERANCE);
}

test.describe('Browser Panel', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Can open and interact with the browser panel', async ({ page }) => {
        // By default, the browser panel might be closed or open, but let's ensure we can toggle it
        const toggleButton = page.getByRole('button', { name: /Toggle browser/i });
        await expect(toggleButton).toBeVisible();

        // The browser panel
        const browserPanel = page.getByRole('complementary', { name: 'Browser panel' });

        // If it's not visible, click the toggle to open it
        if (!(await browserPanel.isVisible())) {
            await toggleButton.click();
            await expect(browserPanel).toBeVisible();
        }

        // Test the Search input
        const searchInput = browserPanel.getByRole('searchbox', { name: /Search browser/i });
        await expect(searchInput).toBeVisible();

        // Fill out a search query
        await searchInput.fill('Synth');
        await expect(searchInput).toHaveValue('Synth');

        // Close from the top bar toggle, then reopen and close it again.
        await toggleButton.click();
        await expect(browserPanel).not.toBeVisible();

        await toggleButton.click();
        await expect(browserPanel).toBeVisible();
        await toggleButton.click();
        await expect(browserPanel).not.toBeVisible();
    });

    test('restores Library, Macros and Project content geometry at the default sidebar width', async ({ page }) => {
        const browserPanel = page.getByRole('complementary', { name: 'Browser panel' });
        if (!(await browserPanel.isVisible())) {
            await page.getByRole('button', { name: /Toggle browser/i }).click();
        }
        await expect(browserPanel).toBeVisible();

        const panel = await browserPanel.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return { left: rect.left, width: rect.width };
        });
        expect(Math.abs(panel.width - 222), 'default sidebar width').toBeLessThanOrEqual(GEOMETRY_TOLERANCE);

        // Every Library box is 201px at x=10, the box the Instruments and Effects rows have.
        await browserPanel.getByRole('tab', { name: 'Library', exact: true }).click();
        const libraryTab = browserPanel.getByRole('tabpanel', { name: 'Library' });
        const folders = browserPanel.getByTestId('browser-folders-content');
        await expect(libraryTab).toBeVisible();
        await expect(folders).toBeVisible();
        expectContentBox(await contentBoxOf(libraryTab, panel.left), { left: 10, width: 201 }, 'Library tab content');
        expectContentBox(await contentBoxOf(folders, panel.left), { left: 10, width: 201 }, 'Folders content');

        await browserPanel.getByRole('tab', { name: 'Imported', exact: true }).click();
        const imported = browserPanel.getByTestId('browser-imported-content');
        await expect(imported).toBeVisible();
        expectContentBox(await contentBoxOf(imported, panel.left), { left: 10, width: 201 }, 'Imported content');

        await browserPanel.getByRole('tab', { name: 'Find', exact: true }).click();
        const find = browserPanel.getByTestId('browser-find-content');
        await expect(find).toBeVisible();
        expectContentBox(await contentBoxOf(find, panel.left), { left: 10, width: 201 }, 'Find content');

        await open_browser_macros(page);
        const macrosView = browserPanel.getByRole('tabpanel', { name: 'Macros' });
        await expect(macrosView).toBeVisible();
        await expect(browserPanel.getByRole('button', { name: 'Start macro recording' })).toBeVisible();
        expectContentBox(await contentBoxOf(macrosView, panel.left), { left: 4, width: 215 }, 'Macros view content');

        await open_browser_project_settings(page);
        const projectView = browserPanel.getByRole('tabpanel', { name: 'Project Settings' });
        await expect(projectView).toBeVisible();
        await expect(browserPanel.getByText('Project Meta', { exact: true })).toBeVisible();
        expectContentBox(await contentBoxOf(projectView, panel.left), { left: 4, width: 215 }, 'Project view content');
    });

    test('shows a Library folder name in full, on a row like the Instruments rows that Enter and Space open', async ({
        page,
    }) => {
        const browserPanel = page.getByRole('complementary', { name: 'Browser panel' });
        if (!(await browserPanel.isVisible())) {
            await page.getByRole('button', { name: /Toggle browser/i }).click();
        }
        await expect(browserPanel).toBeVisible();

        const presetsRow = browserPanel.getByRole('button', { name: /^My Presets/ });
        await expect(presetsRow).toBeVisible();
        const presetsBox = await presetsRow.boundingBox();

        // The first launch seeds the factory folder and opens it, so the folder list is one step back.
        await browserPanel.getByRole('tab', { name: 'Library', exact: true }).click();
        const back = browserPanel.getByRole('button', { name: 'Back to Folders from Factory Samples' });
        await expect(back).toBeVisible({ timeout: 20_000 });
        expect(await back.locator('span').evaluate((name) => name.scrollWidth <= name.clientWidth)).toBe(true);
        await back.click();

        const folderRow = browserPanel.getByRole('button', { name: /^Library folder Factory Samples,/ });
        await expect(folderRow).toBeVisible();
        const folderBox = await folderRow.boundingBox();
        if (presetsBox === null || folderBox === null) {
            throw new Error('Expected both rows to have a box');
        }
        expectContentBox(
            { left: folderBox.x, width: folderBox.width },
            { left: presetsBox.x, width: presetsBox.width },
            'Library folder row'
        );
        expect(Math.abs(folderBox.height - presetsBox.height), 'row height').toBeLessThanOrEqual(GEOMETRY_TOLERANCE);

        for (const key of ['Enter', 'Space']) {
            await folderRow.focus();
            await page.keyboard.press(key);
            await expect(back).toBeVisible();
            await back.click();
        }
    });

    test('renders pressed-in search cards and shared root geometry at the default sidebar width', async ({ page }) => {
        const browserPanel = page.getByRole('complementary', { name: 'Browser panel' });
        if (!(await browserPanel.isVisible())) {
            await page.getByRole('button', { name: /Toggle browser/i }).click();
        }
        await expect(browserPanel).toBeVisible();

        const panel = await browserPanel.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return { left: rect.left, width: rect.width };
        });
        expect(Math.abs(panel.width - 222), 'default sidebar width').toBeLessThanOrEqual(GEOMETRY_TOLERANCE);

        const searchInput = browserPanel.getByRole('searchbox', { name: 'Search browser' });
        await expect(searchInput).toHaveValue('');

        await browserPanel.getByRole('tab', { name: 'Effects', exact: true }).click();
        await expect(searchInput).toHaveValue('');
        const effectsRootBody = browserPanel.getByTestId('browser-route-body');
        await expect(effectsRootBody).toBeVisible();
        expectContentBox(
            await contentBoxOf(effectsRootBody, panel.left),
            { left: 10, width: 201 },
            'Effects root body'
        );
        const effectsRootFooter = browserPanel.getByTestId('browser-route-footer');
        await expect(effectsRootFooter).toBeVisible();
        expectContentBox(
            await contentBoxOf(effectsRootFooter, panel.left),
            { left: 10, width: 203 },
            'Effects root footer'
        );

        await searchInput.fill('Gluten');
        const glutenCard = browserPanel.getByRole('button', { name: /^Gluten Compressor/i });
        await expect(glutenCard).toBeVisible();
        await expect(browserPanel.getByRole('button', { name: /^Gluten Dynamics/i })).toHaveCount(0);

        const effectsSearchBody = browserPanel.getByTestId('browser-route-body');
        await expect(effectsSearchBody).toBeVisible();
        expectContentBox(
            await contentBoxOf(effectsSearchBody, panel.left),
            { left: 10, width: 201 },
            'Effects search body'
        );
        const effectsSearchFooter = browserPanel.getByTestId('browser-route-footer');
        await expect(effectsSearchFooter).toBeVisible();
        expectContentBox(
            await contentBoxOf(effectsSearchFooter, panel.left),
            { left: 10, width: 203 },
            'Effects search footer'
        );
        await expectPressedInSearchCard(glutenCard, panel.left, 'Effects search Gluten card');

        await browserPanel.getByRole('tab', { name: 'Instruments', exact: true }).click();
        await searchInput.fill('Toaster');
        const toasterCard = browserPanel.getByRole('button', { name: /^Toaster Drum machine/i });
        await expect(toasterCard).toBeVisible();
        await expect(browserPanel.getByRole('button', { name: /^Toaster Drums/i })).toHaveCount(0);

        const instrumentsSearchBody = browserPanel.getByTestId('browser-route-body');
        await expect(instrumentsSearchBody).toBeVisible();
        expectContentBox(
            await contentBoxOf(instrumentsSearchBody, panel.left),
            { left: 10, width: 201 },
            'Instruments search body'
        );
        await expectPressedInSearchCard(toasterCard, panel.left, 'Instruments search Toaster card');
    });

    test('keeps category and My Presets search bodies aligned with the root at the default sidebar width', async ({
        page,
    }) => {
        const browserPanel = page.getByRole('complementary', { name: 'Browser panel' });
        if (!(await browserPanel.isVisible())) {
            await page.getByRole('button', { name: /Toggle browser/i }).click();
        }
        await expect(browserPanel).toBeVisible();

        const panel = await browserPanel.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return { left: rect.left, width: rect.width };
        });
        expect(Math.abs(panel.width - 222), 'default sidebar width').toBeLessThanOrEqual(GEOMETRY_TOLERANCE);

        const searchInput = browserPanel.getByRole('searchbox', { name: 'Search browser' });
        await browserPanel.getByRole('tab', { name: 'Instruments', exact: true }).click();
        await searchInput.fill('');
        await expect(searchInput).toHaveValue('');

        const synthRow = browserPanel.getByRole('button', { name: /^Synth\b/ });
        await expect(synthRow).toBeVisible();
        await synthRow.click();

        const backButton = browserPanel.getByRole('button', { name: /, back$/ });
        await expect(backButton).toBeVisible();

        const query = 'zzzz-no-matching-instrument';
        await searchInput.fill(query);
        await expect(searchInput).toHaveValue(query);
        await expect(browserPanel.getByText('No presets in this category.')).toBeVisible();
        await expect(browserPanel.getByText(/result(s)? for/i)).toHaveCount(0);
        await expect(backButton).toBeVisible();
        const categoryBody = browserPanel.getByTestId('browser-route-body');
        await expect(categoryBody).toBeVisible();
        expectContentBox(
            await contentBoxOf(categoryBody, panel.left),
            { left: 10, width: 201 },
            'Category search body'
        );

        await searchInput.fill('');
        await expect(searchInput).toHaveValue('');
        await backButton.click();

        const myPresetsRow = browserPanel.getByRole('button', { name: /^My Presets/ });
        await expect(myPresetsRow).toBeVisible();
        await myPresetsRow.click();
        await expect(backButton).toBeVisible();

        await searchInput.fill(query);
        await expect(searchInput).toHaveValue(query);
        await expect(browserPanel.getByText('No presets in this category.')).toBeVisible();
        await expect(browserPanel.getByText(/result(s)? for/i)).toHaveCount(0);
        await expect(backButton).toBeVisible();
        const userBody = browserPanel.getByTestId('browser-route-body');
        await expect(userBody).toBeVisible();
        expectContentBox(await contentBoxOf(userBody, panel.left), { left: 10, width: 201 }, 'My Presets search body');
    });
});
