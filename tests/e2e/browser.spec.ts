import { type Locator } from '@playwright/test';

import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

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

        // Test closing the browser panel from the top bar toggle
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

        // Base content boxes: tabpanel 215px at x=4, Folders 207px at x=8, Imported/Find 199px at x=12.
        await browserPanel.getByRole('tab', { name: 'Library', exact: true }).click();
        const libraryTab = browserPanel.getByRole('tabpanel', { name: 'Library' });
        const folders = browserPanel.getByTestId('browser-folders-content');
        await expect(libraryTab).toBeVisible();
        await expect(folders).toBeVisible();
        expectContentBox(await contentBoxOf(libraryTab, panel.left), { left: 4, width: 215 }, 'Library tab content');
        expectContentBox(await contentBoxOf(folders, panel.left), { left: 8, width: 207 }, 'Folders content');

        await browserPanel.getByRole('tab', { name: 'Imported', exact: true }).click();
        const imported = browserPanel.getByTestId('browser-imported-content');
        await expect(imported).toBeVisible();
        expectContentBox(await contentBoxOf(imported, panel.left), { left: 12, width: 199 }, 'Imported content');

        await browserPanel.getByRole('tab', { name: 'Find', exact: true }).click();
        const find = browserPanel.getByTestId('browser-find-content');
        await expect(find).toBeVisible();
        expectContentBox(await contentBoxOf(find, panel.left), { left: 12, width: 199 }, 'Find content');

        await browserPanel.getByRole('tab', { name: 'Macros', exact: true }).click();
        const macrosTab = browserPanel.getByRole('tabpanel', { name: 'Macros' });
        await expect(macrosTab).toBeVisible();
        await expect(browserPanel.getByRole('button', { name: 'Start macro recording' })).toBeVisible();
        expectContentBox(await contentBoxOf(macrosTab, panel.left), { left: 4, width: 215 }, 'Macros tab content');

        await browserPanel.getByRole('tab', { name: 'Project', exact: true }).click();
        const projectTab = browserPanel.getByRole('tabpanel', { name: 'Project' });
        await expect(projectTab).toBeVisible();
        await expect(browserPanel.getByText('Project Meta', { exact: true })).toBeVisible();
        expectContentBox(await contentBoxOf(projectTab, panel.left), { left: 4, width: 215 }, 'Project tab content');
    });
});
