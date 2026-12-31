import { expect, test } from './e2eTest';
import {
    launch_from_template,
    launch_new_project,
    open_browser_instrument,
    open_browser_project_settings,
    setupWorkspace,
} from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

// ---------------------------------------------------------------------------
// Instrument panels — opening via the Browser Instruments tab exposes their
// panel-internal search inputs and macro controls.
// ---------------------------------------------------------------------------

test.describe('Instrument panels via Browser', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(60000);
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Fermenter card creates a track and opens the panel with a macro chosen', async ({ page }) => {
        await open_browser_instrument({ page, instrument: 'Fermenter' });

        // The macro rig is always visible in the Fermenter panel, with a macro chosen.
        const rig = page.getByRole('complementary', { name: 'Macro rig', exact: true });
        await expect(rig.getByRole('button', { name: 'Brightness', exact: true, pressed: true })).toBeVisible();
    });

    test('Toaster card opens the panel with the kit search input', async ({ page }) => {
        await open_browser_instrument({ page, instrument: 'Toaster' });
        await page.getByRole('button', { name: 'Kits', exact: true }).click();

        await expect(page.getByRole('textbox', { name: 'Search Toaster kits' })).toBeVisible();
    });

    test('Levain card creates a Levain track in the track list', async ({ page }) => {
        await open_browser_instrument({ page, instrument: 'Levain' });

        // The card creates a Levain instrument track (real state mutation).
        const track_list = page.getByRole('grid', { name: /Track list/i });
        await expect(track_list.getByRole('row', { name: /Levain/i }).first()).toBeVisible();
    });
});

// ---------------------------------------------------------------------------
// Session view — empty state when no tracks; scene buttons when tracks exist.
// ---------------------------------------------------------------------------

test.describe('Session view', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.getByRole('button', { name: 'Toggle bottom dock' }).click();
        await page.locator('#bottom-dock-tab-session').click();
    });

    test('A fresh project shows the empty state and no scene-launch buttons', async ({ page }) => {
        // The master is not a launch column, so a project with no tracks has nothing to launch.
        await expect(page.getByText('No session tracks yet')).toBeVisible();
        await expect(page.getByRole('button', { name: /Launch scene 1/i })).toHaveCount(0);
    });

    test('Session view exposes scene-launch buttons once a track exists', async ({ page }) => {
        await add_track(page, 'MIDI');
        await expect(page.getByRole('button', { name: /Launch scene 1/i })).toBeVisible();
        await expect(page.getByRole('button', { name: /Launch scene 8/i })).toBeVisible();
    });

    test('Adding a track adds a session column for that track', async ({ page }) => {
        await add_track(page, 'MIDI');
        const heads = page.getByRole('list', { name: 'Session tracks' });
        await expect(heads.getByRole('listitem').filter({ hasText: 'MIDI 1' })).toBeVisible();
        // A track with no clips has no slot to press.
        await expect(page.getByRole('button', { name: /^MIDI 1 scene \d/ })).toHaveCount(0);
    });
});

// ---------------------------------------------------------------------------
// Adjustment layers — Add opens a menu; creating a layer grows the strip.
// ---------------------------------------------------------------------------

test.describe('Adjustment layers', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');
    });

    test('Add adjustment layer opens an effect-type menu and creating one adds a row', async ({ page }) => {
        const strip = page.getByRole('region', { name: 'Adjustment layers' });
        // With no layer there is no strip; the first one comes from the track list's add menu.
        await expect(strip).toHaveCount(0);
        await page.getByRole('button', { name: 'Add track' }).click();
        await page.getByRole('menuitem', { name: 'Add Adjustment Layer' }).click();
        await page.getByRole('menuitem', { name: 'Volume', exact: true }).click();
        await expect(strip.getByText(/Volume Layer/i)).toBeVisible();

        // Later layers come from the same menu.
        await page.getByRole('button', { name: 'Add track' }).click();
        await page.getByRole('menuitem', { name: 'Add Adjustment Layer' }).click();
        const eq_item = page.getByRole('menuitem', { name: 'EQ', exact: true });
        await expect(eq_item).toBeVisible();
        await eq_item.click();

        // A layer row appears (named "Eq Layer").
        await expect(strip.getByText(/Eq Layer/i)).toBeVisible();
    });
});

// ---------------------------------------------------------------------------
// Tempo map — adding a change grows the list (regression guard).
// ---------------------------------------------------------------------------

test.describe('Tempo map editor', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Adding a tempo change replaces the empty state with a change row', async ({ page }) => {
        await page.getByTestId('transport-tempo').click();
        const dialog = page.getByRole('region', { name: 'Tempo map editor' });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByText('No tempo changes')).toBeVisible();

        await dialog.getByRole('spinbutton', { name: 'New tempo change beat' }).fill('8');
        await dialog.getByRole('spinbutton', { name: 'New tempo change BPM' }).fill('140');
        await dialog.getByRole('button', { name: 'Add tempo change' }).click();

        await expect(dialog.getByText('No tempo changes')).toHaveCount(0);
        await expect(dialog.getByText(/Beat 8/)).toBeVisible();
    });
});

// ---------------------------------------------------------------------------
// Undo key — names the last action with its handler-described label.
// ---------------------------------------------------------------------------

test.describe('Undo key last-action text', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Adding a MIDI track writes "Last: Add midi track" to the Undo tooltip', async ({ page }) => {
        await add_track(page, 'MIDI');
        await page.waitForTimeout(500);

        await page.getByTestId('transport-undo').hover();
        await expect(page.getByRole('tooltip')).toContainText(/Last: Add midi track/i);
    });
});

// ---------------------------------------------------------------------------
// Browser tab switching — each tab swaps the rendered content heading.
// ---------------------------------------------------------------------------

test.describe('Browser tab switching', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(60000);
        await setupWorkspace(page);
        await launch_from_template({ page, template_name: /EDM/i });
    });

    test('Switching tabs updates the browser route title', async ({ page }) => {
        const browser = page.getByRole('complementary', { name: 'Browser panel' });

        await browser.getByRole('tab', { name: 'Effects', exact: true }).click();
        await expect(browser.getByText(/Effects/i).first()).toBeVisible();

        await open_browser_project_settings(page);
        await expect(browser.getByText(/Project/i).first()).toBeVisible();
    });
});
