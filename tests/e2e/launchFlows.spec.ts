import { type Locator } from '@playwright/test';
import { stringify as superjsonStringify } from 'superjson';

import { chooseProjectDirectory } from './chosenProjectDirectory';
import { expect, test } from './e2eTest';
import {
    launch_new_project,
    launch_new_project_via_ui,
    RECENT_PROJECTS_STORAGE_KEY,
    setupWorkspace,
    wait_for_launch_first_paint,
    wait_for_workspace_ready,
} from './e2eUtils';

type Box = { x: number; y: number; width: number; height: number };

const boxOf = async (locator: Locator, name: string): Promise<Box> => {
    const box = await locator.boundingBox();
    if (box === null) {
        throw new Error(`${name} has no bounding box`);
    }
    return box;
};

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

test.describe('Launch Screen & Project Entry', () => {
    test.describe('Launch screen', () => {
        test.beforeEach(async ({ page }) => {
            await setupWorkspace(page);
        });

        test('keeps every home action reachable at 900 by 700', async ({ page }) => {
            await page.setViewportSize({ width: 900, height: 700 });
            await wait_for_launch_first_paint(page);
            const scroller = page.getByTestId('launch-scroller');
            const plate = page.getByTestId('launch-start-plate');
            await expect(plate).toBeVisible();

            // One column here, so the page itself scrolls and nothing spills sideways.
            const overflow = await scroller.evaluate((element) => ({
                clientHeight: element.clientHeight,
                clientWidth: element.clientWidth,
                scrollHeight: element.scrollHeight,
                scrollWidth: element.scrollWidth,
            }));
            expect(overflow.scrollHeight).toBeGreaterThan(overflow.clientHeight);
            expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);

            for (const control of [
                page.locator('#launch-new-project'),
                page.locator('#launch-import-dawproject'),
                page.getByRole('button', { name: 'Cinematic' }),
                page.getByRole('button', { name: /Nebula Drift/i }),
            ]) {
                await control.scrollIntoViewIfNeeded();
                await expect(control).toBeInViewport({ ratio: 1 });
            }
        });

        test('keeps the two plates within a wide window', async ({ page }) => {
            await page.setViewportSize({ width: 1440, height: 900 });
            await wait_for_launch_first_paint(page);
            const scroller = page.getByTestId('launch-scroller');

            const plate_box = await boxOf(page.getByTestId('launch-start-plate'), 'Start plate');
            expect(plate_box.width).toBe(320);
            const overflow = await scroller.evaluate((element) => element.scrollHeight - element.clientHeight);
            expect(overflow).toBeLessThanOrEqual(0);
        });

        test('scrolls the tabs away with the cards', async ({ page }) => {
            await page.setViewportSize({ width: 1000, height: 700 });
            await wait_for_launch_first_paint(page);
            const tab_list = page.getByRole('tablist', { name: 'Template category' });
            // The workspace under the start screen has a tab panel of its own.
            const shelf = page.getByRole('region', { name: 'Create a project' });
            const last_card = shelf.getByRole('tabpanel').getByRole('button').last();
            const tabs_box = await boxOf(tab_list, 'Template category tabs');

            await last_card.scrollIntoViewIfNeeded();

            await expect(last_card).toBeInViewport({ ratio: 1 });
            expect((await boxOf(tab_list, 'Template category tabs')).y).toBeLessThan(tabs_box.y);
        });

        test('Can browse the template grid and filter by category', async ({ page }) => {
            const launch_screen = page.getByLabel('Sourdaw — start a project');
            await launch_screen.waitFor({ state: 'visible' });

            await expect(page.getByRole('region', { name: 'Create a project' })).toBeVisible();
            await expect(page.getByRole('button', { name: 'Empty Project' })).toHaveCount(0);
            await expect(page.getByRole('button', { name: 'EDM' })).toBeVisible();
            await expect(page.getByRole('button', { name: 'Cinematic' })).toBeVisible();

            await page.getByRole('tab', { name: 'Film', exact: true }).click();

            await expect(page.getByRole('button', { name: 'Cinematic' })).toBeVisible();
            await expect(page.getByRole('button', { name: 'EDM' })).toBeHidden();
        });

        test('Template view keeps its place and card size under every category filter', async ({ page }) => {
            await page.getByLabel('Sourdaw — start a project').waitFor({ state: 'visible' });

            const panel = page.getByRole('region', { name: 'Create a project' }).getByRole('tabpanel');
            const tab_list = page.getByRole('tablist', { name: 'Template category' });
            const card = page.getByRole('button', { name: 'Cinematic' });
            await expect(panel).toBeVisible();
            await expect(card).toBeVisible();

            const panel_box = await boxOf(panel, 'Card area');
            const tabs_box = await boxOf(tab_list, 'Template category tabs');
            const all_card_box = await boxOf(card, 'Cinematic card');

            for (const name of ['Music', 'Demos', 'Podcast', 'Film']) {
                await page.getByRole('tab', { name, exact: true }).click();
                await expect(page.getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
                const panel_now = await boxOf(panel, 'Card area');
                const tabs_now = await boxOf(tab_list, 'Template category tabs');
                expect(Math.abs(panel_now.y - panel_box.y)).toBeLessThanOrEqual(1);
                expect(Math.abs(tabs_now.y - tabs_box.y)).toBeLessThanOrEqual(1);
            }

            await expect(card).toBeVisible();
            const film_card_box = await boxOf(card, 'Cinematic card');
            expect(Math.abs(film_card_box.height - all_card_box.height)).toBeLessThanOrEqual(1);
        });

        test('Can load a template from the grid and enter the workspace', async ({ page }) => {
            test.setTimeout(60000);
            const launch_screen = page.getByLabel('Sourdaw — start a project');
            await launch_screen.waitFor({ state: 'visible' });

            await page.getByRole('button', { name: 'Lo-fi' }).click();
            await wait_for_workspace_ready(page);

            const track_list = page.getByRole('grid', { name: /Track list/i });
            await expect(track_list).toBeVisible();
            await expect(track_list.getByRole('row').first()).toBeVisible();
        });

        test('Can browse demos and load Nebula Drift', async ({ page }) => {
            test.setTimeout(60000);
            const launch_screen = page.getByLabel('Sourdaw — start a project');
            await launch_screen.waitFor({ state: 'visible' });

            await page.getByRole('tab', { name: 'Demos', exact: true }).click();
            await expect(page.getByRole('button', { name: /Nebula Drift/i })).toBeVisible();

            await page.getByRole('button', { name: /Nebula Drift/i }).click();
            await wait_for_workspace_ready(page);

            await expect(page.getByRole('button', { name: /^Project menu: Nebula Drift/ })).toBeVisible();
            const track_list = page.getByRole('grid', { name: /Track list/i });
            await expect(track_list.getByRole('row').filter({ hasText: 'Sub Drone' }).first()).toBeVisible();
            await expect(page.getByRole('region', { name: 'Arrangement sections' })).toContainText('Intro Drift');
        });

        test('Reduced motion drops the launch overlay exit transition', async ({ page }) => {
            const launch_screen = page.getByLabel('Sourdaw — start a project');
            await launch_screen.waitFor({ state: 'visible' });
            await expect(launch_screen).toHaveCSS('transition-property', 'none');

            await launch_new_project_via_ui(page);
        });

        test.describe('with full motion', () => {
            test.use({ reducedMotion: 'no-preference' });

            test('Launch overlay fades out into the workspace', async ({ page }) => {
                const launch_screen = page.getByLabel('Sourdaw — start a project');
                await launch_screen.waitFor({ state: 'visible' });
                await expect(launch_screen).toHaveCSS('transition-property', 'opacity');
                await expect(launch_screen).toHaveCSS('transition-duration', '0.2s');

                await launch_new_project_via_ui(page);
            });
        });
    });

    test.describe('Launch screen with a recent project', () => {
        test.beforeEach(async ({ page }) => {
            const seeded = superjsonStringify([{ name: 'Recent Mix', key: 'e2e-recent', updatedAt: Date.now() }]);
            await setupWorkspace(page, {
                localStorage: [{ name: RECENT_PROJECTS_STORAGE_KEY, value: seeded }],
            });
        });

        test('Can navigate back from All projects to home', async ({ page }) => {
            const launch_screen = page.getByLabel('Sourdaw — start a project');
            await launch_screen.waitFor({ state: 'visible' });

            await page.getByRole('button', { name: 'All projects…' }).click();
            await expect(page.getByRole('heading', { name: 'All projects' })).toBeVisible();
            await expect(page.getByRole('region', { name: 'Create a project' })).toHaveCount(0);

            await page.getByRole('button', { name: 'Back to home' }).click();
            await expect(page.getByRole('region', { name: 'Create a project' })).toBeVisible();
            await expect(page.locator('#launch-new-project')).toBeVisible();
        });

        test('brings All projects into view when it opens below the start plate', async ({ page }) => {
            await page.setViewportSize({ width: 900, height: 360 });
            await wait_for_launch_first_paint(page);
            const link = page.getByRole('button', { name: 'All projects…' });
            // The link is on screen, so choosing it scrolls nothing, and the view opens under the start plate,
            // which runs off the bottom: nothing but the view itself can bring its heading up.
            await expect(link).toBeInViewport({ ratio: 1 });
            const plate_box = await boxOf(page.getByTestId('launch-start-plate'), 'Start plate');
            expect(plate_box.y + plate_box.height).toBeGreaterThan(360);

            await link.click();

            await expect(page.getByRole('heading', { name: 'All projects' })).toBeInViewport({ ratio: 1 });
            await expect(page.getByRole('button', { name: 'Back to home' })).toBeFocused();
        });
    });

    test.describe('Project menu', () => {
        test.beforeEach(async ({ page }) => {
            await setupWorkspace(page);
            await launch_new_project(page);
        });

        test('Can open the project menu and see all items', async ({ page }) => {
            await page.getByRole('button', { name: 'Project menu' }).click();
            const menu = page.getByRole('menu', { name: 'Project menu' });
            await expect(menu).toBeVisible();
            await expect(menu.getByRole('menuitem', { name: 'New Project' })).toBeVisible();
            await expect(menu.getByRole('menuitem', { name: 'New from Template…' })).toBeVisible();
            await expect(menu.getByRole('menuitem', { name: 'Load Demo Project…' })).toBeVisible();
            await expect(menu.getByRole('menuitem', { name: 'Save' })).toBeVisible();
            await expect(menu.getByRole('menuitem', { name: 'Export Audio…' })).toBeVisible();
            await expect(menu.getByRole('menuitem', { name: 'Export Project File…' })).toBeVisible();
            await expect(menu.getByRole('menuitem', { name: 'Import Project File…' })).toBeVisible();
        });

        test('Can close the project menu with Escape', async ({ page }) => {
            await page.getByRole('button', { name: 'Project menu' }).click();
            const menu = page.getByRole('menu', { name: 'Project menu' });
            await expect(menu).toBeVisible();

            await page.keyboard.press('Escape');

            await expect(menu).toBeHidden();
        });

        test('Can open template chooser from the project menu', async ({ page }) => {
            await page.getByRole('button', { name: 'Project menu' }).click();
            const menu = page.getByRole('menu', { name: 'Project menu' });
            await menu.getByRole('menuitem', { name: 'New from Template…' }).click();

            await expect(page.getByText('Start a new project')).toBeVisible();
            await expect(page.getByRole('button', { name: 'EDM' })).toBeVisible();
        });
    });

    test.describe('Project persistence', () => {
        test.beforeEach(async ({ page }) => {
            await setupWorkspace(page);
            await launch_new_project(page);
        });

        test('Saving the project clears the unsaved changes indicator', async ({ page }) => {
            await chooseProjectDirectory(page);
            await page.keyboard.press(`${MOD}+k`);
            await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
            await page.getByRole('option', { name: 'Add MIDI Track' }).click();

            await expect(page.locator('[title="Unsaved changes"]')).toBeVisible({ timeout: 10000 });

            await page.keyboard.press(`${MOD}+s`);

            await expect(page.locator('[title="Unsaved changes"]')).toBeHidden({ timeout: 10000 });
        });

        test('Can rename the project from the transport bar', async ({ page }) => {
            const project_button = page.getByRole('button', { name: 'Untitled Project' });
            await project_button.click();
            await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();

            const input = page.locator('input:focus');
            await input.fill('My Test Song');
            await input.press('Enter');

            await expect(page.getByRole('button', { name: 'My Test Song' })).toBeVisible();
        });
    });
});
