import { expect, test } from './e2eTest';
import { launch_from_template, setupWorkspace } from './e2eUtils';
import { open_inspector_row } from './helpers/inspectorRows';

// Two Inspector/Transport checks from the final audit:
//
// 1. Master Inspector Analysis & Metering — verifies that the disconnected
//    Spatial Panner analyzer is excluded from both analyzer selectors and is
//    not mounted as a slider control.
// 2. ArrangementSelector — the TransportBar dropdown that manages arrangement
//    snapshots. It only mounts once the project holds more than one
//    arrangement, so this spec seeds a second snapshot through the real
//    createArrangement use case (the same call the menu's "New Arrangement"
//    item makes) before opening it.

test.describe('SpatialPanner and ArrangementSelector', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_from_template({ page, template_name: 'EDM' });
    });

    test('Master Inspector excludes the disconnected Spatial Panner analyzer', async ({ page }) => {
        // The Analysis & Metering section is master-only; "Select Master Track"
        // in the track list's options is the reliable way to select the master
        // track on a template launch (a user track may already be selected).
        await page.getByRole('button', { name: 'Track options', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Select Master Track' }).click();

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await expect(inspector.getByText('Analysis & Metering')).toBeVisible();
        await open_inspector_row(page, 'Analysis & Metering');

        const primary = inspector.getByRole('combobox', { name: 'Primary analyzer', exact: true });
        await expect(primary.locator('option[value="panner"]')).toHaveCount(0);
        await expect(primary.locator('option', { hasText: 'Spatial Panner' })).toHaveCount(0);

        const secondary = inspector.getByRole('combobox', { name: 'Secondary analyzer', exact: true });
        await expect(secondary.locator('option[value="panner"]')).toHaveCount(0);
        await expect(secondary.locator('option', { hasText: 'Spatial Panner' })).toHaveCount(0);

        await expect(page.getByRole('slider', { name: /Spatial panner:/ })).toHaveCount(0);
    });

    test('ArrangementSelector opens its menu and switches the active arrangement', async ({ page }) => {
        const selector = page.getByRole('menuitem', { name: /^Arrangement: / });

        // Seed a second snapshot through the product use case first.
        await page.evaluate(async () => {
            const { createArrangement } =
                await import('/src/modules/Project/useCases/arrangement/createArrangement.ts');
            createArrangement('Arrangement 2');
        });
        await page.getByTestId('project-name').click();
        await expect(selector).toHaveAttribute('aria-expanded', 'false');
        // createArrangement makes the fresh snapshot active, so the menu row
        // names it before the list is opened.
        await expect(selector).toHaveText(/Arrangement 2/);

        await selector.click();
        const menu = page.getByRole('menu', { name: 'Arrangement menu' });
        await expect(menu).toBeVisible();
        await expect(selector).toHaveAttribute('aria-expanded', 'true');
        await expect(menu.getByText('Arrangement 1')).toBeVisible();
        await expect(menu.getByText('Arrangement 2')).toBeVisible();

        // Switching snapshots is the state change: the row follows the newly
        // active arrangement. The list intentionally stays open (only Escape or
        // an outside click closes it), so close it explicitly.
        await menu.getByText('Arrangement 1').click();
        await expect(selector).toHaveText(/Arrangement 1/);
        await page.keyboard.press('Escape');
        await expect(menu).toHaveCount(0);
        await expect(page.getByRole('menu', { name: 'Project menu' })).toHaveCount(0);
    });

    test('ArrangementSelector reveals an inactive Rename action on keyboard focus', async ({ page }) => {
        const selector = page.getByRole('menuitem', { name: /^Arrangement: / });

        await page.evaluate(async () => {
            const { createArrangement } =
                await import('/src/modules/Project/useCases/arrangement/createArrangement.ts');
            createArrangement('Arrangement 2');
        });
        await page.getByTestId('project-name').click();
        await expect(selector).toHaveText(/Arrangement 2/);

        // Opened from the keyboard, so focus goes into the list.
        await selector.press('ArrowRight');
        const menu = page.getByRole('menu', { name: 'Arrangement menu' });
        const activeRadio = menu.getByRole('menuitemradio', { name: 'Arrangement 2' });
        const inactiveRadio = menu.getByRole('menuitemradio', { name: 'Arrangement 1' });
        const activeRename = menu.getByRole('menuitem', { name: 'Rename Arrangement 2' });
        const inactiveRename = menu.getByRole('menuitem', { name: 'Rename Arrangement 1' });
        const newArrangement = menu.getByRole('menuitem', { name: 'New Arrangement' });
        const duplicateArrangement = menu.getByRole('menuitem', { name: 'Duplicate Current' });
        await expect(activeRadio).toBeFocused();

        // Arrow navigation visits each radio and action, wrapping at either end
        // without activating a different arrangement.
        await page.keyboard.press('ArrowDown');
        await expect(activeRename).toBeFocused();
        await page.keyboard.press('ArrowDown');
        await expect(newArrangement).toBeFocused();
        await page.keyboard.press('ArrowDown');
        await expect(duplicateArrangement).toBeFocused();
        await page.keyboard.press('ArrowDown');
        await expect(inactiveRadio).toBeFocused();
        await page.keyboard.press('ArrowDown');
        await expect(inactiveRename).toBeFocused();
        await page.keyboard.press('ArrowDown');
        await expect(activeRadio).toBeFocused();
        await expect(activeRadio).toHaveAttribute('aria-checked', 'true');
        await expect(inactiveRadio).toHaveAttribute('aria-checked', 'false');

        await page.keyboard.press('ArrowUp');
        await expect(inactiveRename).toBeFocused();
        await page.keyboard.press('ArrowUp');
        await expect(inactiveRadio).toBeFocused();
        await page.keyboard.press('ArrowUp');
        await expect(duplicateArrangement).toBeFocused();
        await page.keyboard.press('ArrowUp');
        await expect(newArrangement).toBeFocused();
        await page.keyboard.press('ArrowUp');
        await expect(activeRename).toBeFocused();
        await page.keyboard.press('ArrowUp');
        await expect(activeRadio).toBeFocused();
        await expect(activeRadio).toHaveAttribute('aria-checked', 'true');

        // A menu holds Tab, so the arrow keys are the way to the action.
        await page.keyboard.press('ArrowUp');

        await expect(inactiveRename).toBeFocused();
        await expect(inactiveRename).toHaveCSS('opacity', '1');

        await page.keyboard.press('Enter');
        const renameEditor = menu.getByRole('textbox');
        await expect(renameEditor).toHaveValue('Arrangement 1');
        await page.keyboard.press('Escape');
        await expect(inactiveRadio).toBeFocused();

        await page.keyboard.press('ArrowDown');
        await expect(inactiveRename).toBeFocused();
        await page.keyboard.press('Space');
        await expect(renameEditor).toHaveValue('Arrangement 1');
    });
});
