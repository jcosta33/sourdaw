import { type Locator } from '@playwright/test';

import { chooseProjectDirectory } from './chosenProjectDirectory';
import { expect, test } from './e2eTest';
import {
    launch_new_project,
    launch_new_project_via_ui,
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
            const card = page.getByTestId('launch-home-card');
            const importButton = page.locator('#launch-import-dawproject');
            const exportButton = page.locator('#launch-export-dawproject');
            await expect(card).toBeVisible();
            await expect(page.locator('#launch-new-project')).toBeVisible();
            await expect(page.locator('#launch-from-template')).toBeVisible();
            await expect(page.locator('#launch-demo-project')).toBeVisible();

            const overflow = await card.evaluate((element) => ({
                clientHeight: element.clientHeight,
                scrollHeight: element.scrollHeight,
            }));
            expect(overflow.scrollHeight).toBeGreaterThan(overflow.clientHeight);

            await exportButton.scrollIntoViewIfNeeded();
            const cardBox = await boxOf(card, 'Launch home card');
            for (const [control, name] of [
                [importButton, 'Import project'],
                [exportButton, 'Export project'],
            ] as const) {
                await expect(control).toBeVisible();
                const controlBox = await boxOf(control, name);
                expect(controlBox.y).toBeGreaterThanOrEqual(cardBox.y);
                expect(controlBox.y + controlBox.height).toBeLessThanOrEqual(cardBox.y + cardBox.height);
            }
        });

        test('Can browse the template grid and filter by category', async ({ page }) => {
            const launch_screen = page.getByLabel('Sourdaw — start a project');
            await launch_screen.waitFor({ state: 'visible' });

            await page.locator('#launch-from-template').click();

            await expect(page.getByText('Start a new project')).toBeVisible();
            await expect(page.getByRole('button', { name: 'EDM' })).toBeVisible();
            await expect(page.getByRole('button', { name: 'Cinematic' })).toBeVisible();

            await page.getByRole('tab', { name: 'Film', exact: true }).click();

            await expect(page.getByRole('button', { name: 'Cinematic' })).toBeVisible();
            await expect(page.getByRole('button', { name: 'EDM' })).toBeHidden();
        });

        test('Template view keeps its place and card size under every category filter', async ({ page }) => {
            await page.getByLabel('Sourdaw — start a project').waitFor({ state: 'visible' });
            await page.locator('#launch-from-template').click();

            const back_button = page.getByRole('button', { name: 'Back to home' });
            const tab_list = page.getByRole('tablist', { name: 'Template category' });
            const card = page.getByRole('button', { name: 'Cinematic' });
            await expect(back_button).toBeVisible();
            await expect(card).toBeVisible();

            const back_box = await boxOf(back_button, 'Back button');
            const tabs_box = await boxOf(tab_list, 'Template category tabs');
            const all_card_box = await boxOf(card, 'Cinematic card');

            for (const name of ['Music', 'Demos', 'Podcast', 'Film']) {
                await page.getByRole('tab', { name, exact: true }).click();
                await expect(page.getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
                const back_now = await boxOf(back_button, 'Back button');
                const tabs_now = await boxOf(tab_list, 'Template category tabs');
                expect(Math.abs(back_now.y - back_box.y)).toBeLessThanOrEqual(1);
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

            await page.locator('#launch-from-template').click();
            await expect(page.getByText('Start a new project')).toBeVisible();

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

            await page.locator('#launch-demo-project').click();
            await expect(page.getByText('Start a new project')).toBeVisible();
            await expect(page.getByRole('button', { name: /Nebula Drift/i })).toBeVisible();

            await page.getByRole('button', { name: /Nebula Drift/i }).click();
            await wait_for_workspace_ready(page);

            await expect(page.getByRole('button', { name: /^Project menu: Nebula Drift/ })).toBeVisible();
            const track_list = page.getByRole('grid', { name: /Track list/i });
            await expect(track_list.getByRole('row').filter({ hasText: 'Sub Drone' }).first()).toBeVisible();
            await expect(page.getByRole('region', { name: 'Arrangement sections' })).toContainText('Intro Drift');
        });

        test('Can navigate back from grid view to home', async ({ page }) => {
            const launch_screen = page.getByLabel('Sourdaw — start a project');
            await launch_screen.waitFor({ state: 'visible' });

            await page.locator('#launch-from-template').click();
            await expect(page.getByText('Start a new project')).toBeVisible();

            await page.getByRole('button', { name: 'Back to home' }).click();
            await expect(page.locator('#launch-new-project')).toBeVisible();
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
                await expect(launch_screen).toHaveCSS('transition-property', 'opacity, scale');
                await expect(launch_screen).toHaveCSS('transition-duration', '0.65s');

                await launch_new_project_via_ui(page);
            });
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
