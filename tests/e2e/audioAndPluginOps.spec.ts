import { expect, test } from './e2eTest';
import { launch_from_template, open_browser_instrument, setupWorkspace } from './e2eUtils';

// ---------------------------------------------------------------------------
// Audio clip operations — EDM template tracks + inspector selection.
// ---------------------------------------------------------------------------

test.describe('Audio clip operations', () => {
    test('EDM template loads multiple tracks', async ({ page }) => {
        test.setTimeout(60000);
        await setupWorkspace(page);
        await launch_from_template({ page, template_name: /EDM/i });

        const track_list = page.getByRole('grid', { name: /Track list/i });
        expect(await track_list.getByRole('row').count()).toBeGreaterThanOrEqual(2);
    });

    test('Selecting a track shows it in the inspector', async ({ page }) => {
        test.setTimeout(60000);
        await setupWorkspace(page);
        await launch_from_template({ page, template_name: /EDM/i });

        const track_list = page.getByRole('grid', { name: /Track list/i });
        await track_list
            .getByRole('row')
            .first()
            .click({ position: { x: 8, y: 8 } });
        await page.waitForTimeout(500);

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await expect(inspector).toBeVisible();
    });
});

// ---------------------------------------------------------------------------
// Plugin browser — Add device menu lists available devices.
// ---------------------------------------------------------------------------

test.describe('Plugin browser and scan', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(60000);
        await setupWorkspace(page);
        await launch_from_template({ page, template_name: /EDM/i });
    });

    test('Add device menu lists the built-in effects', async ({ page }) => {
        const track_list = page.getByRole('grid', { name: /Track list/i });
        await track_list
            .getByRole('row')
            .first()
            .click({ position: { x: 8, y: 8 } });
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });

        await inspector.getByRole('button', { name: 'Add device' }).click();
        await page.waitForTimeout(500);

        const names = (await page.getByRole('menuitem').allInnerTexts()).join(' | ');
        expect(names).toMatch(/Gluten/);
        expect(names).toMatch(/Bacteria/);
    });
});

// ---------------------------------------------------------------------------
// Fermenter panel — Macro combobox accessible after opening via Browser.
// ---------------------------------------------------------------------------

test.describe('Fermenter panel controls', () => {
    test('Fermenter card opens the panel with a macro chosen', async ({ page }) => {
        test.setTimeout(60000);
        await setupWorkspace(page);
        await launch_from_template({ page, template_name: /EDM/i });

        await open_browser_instrument({ page, instrument: 'Fermenter' });

        // The macro rig is always present in the mounted Fermenter panel, with a macro chosen.
        const rig = page.getByRole('complementary', { name: 'Macro rig', exact: true });
        await expect(rig.getByRole('button', { name: 'Brightness', exact: true, pressed: true })).toBeVisible();
    });
});
