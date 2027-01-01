import { expect, test } from './e2eTest';
import { hover_track_row, launch_new_project, setupWorkspace } from './e2eUtils';
import { open_inspector_row } from './helpers/inspectorRows';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

test.describe('Inspector — Track Properties', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.keyboard.press(`${MOD}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
        await page.getByRole('option', { name: 'Add MIDI Track' }).click();
    });

    test('Inspector shows track properties with interactive controls for selected track', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await expect(inspector).toBeVisible();
        await expect(inspector.getByRole('button', { name: 'Rename track: MIDI 1', exact: true })).toHaveText('MIDI 1');
        await expect(inspector.getByText(/^midi$/i)).toHaveCount(0);
        await open_inspector_row(page, 'Role and Color');
        await expect(inspector.getByText('Color', { exact: true })).toBeVisible();
        await expect(inspector.getByText('Volume', { exact: true })).toBeVisible();
        await expect(inspector.getByText('Devices')).toBeVisible();
        const color_buttons = inspector.getByRole('button', { name: /Set color/i });
        const color_count = await color_buttons.count();
        expect(color_count).toBeGreaterThan(0);
    });

    test('Can toggle track arm from track header', async ({ page }) => {
        const track_list = page.getByRole('grid', { name: /Track list/i });
        await hover_track_row(track_list.getByRole('button', { name: /^Arm / }));
        await track_list.getByRole('button', { name: /^Arm / }).click();
        await expect(track_list.getByRole('button', { name: /^Disarm/ })).toBeVisible({ timeout: 5000 });
    });

    test('Can toggle track mute from track header', async ({ page }) => {
        const track_list = page.getByRole('grid', { name: /Track list/i });
        await track_list.getByRole('button', { name: /^Mute / }).click();
        await expect(track_list.getByRole('button', { name: /^Unmute/ })).toBeVisible({ timeout: 5000 });
    });

    test('Can toggle track solo from track header', async ({ page }) => {
        const track_list = page.getByRole('grid', { name: /Track list/i });
        await track_list.getByRole('button', { name: /^Solo / }).click();
        await expect(track_list.getByRole('button', { name: /^Unsolo/ })).toBeVisible({ timeout: 5000 });
    });

    // inspectorTestId owns the gain step; this case checks only the displayed value.
    test('Track gain readout shows a numeric value', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        const gain = inspector.getByRole('spinbutton', { name: /volume$/i });
        await expect(gain).toBeVisible();
        const value = await gain.getAttribute('aria-valuenow');
        expect(value).not.toBeNull();
    });

    test('Can add a device to the track chain', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await inspector.getByRole('button', { name: 'Add device' }).click();

        const grinder = page.getByRole('menuitem', { name: /Grinder/i });
        await expect(grinder).toBeVisible({ timeout: 5000 });
        await grinder.click();

        await expect(inspector.getByText(/Grinder/i)).toBeVisible({ timeout: 5000 });
    });

    test('Can write notes for the track', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await open_inspector_row(page, 'Notes');
        const notes = inspector.getByRole('textbox', { name: /Notes/i });
        await notes.fill('Test notes for this track');
        await expect(notes).toHaveValue('Test notes for this track');
    });

    test('Can create a VCA track', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await open_inspector_row(page, 'VCA group');
        await inspector.getByRole('button', { name: /Create VCA track/i }).click();
        const vca_select = inspector.getByRole('combobox', { name: 'VCA track' });
        await expect(vca_select).toBeVisible();
        await expect(vca_select.locator('option:checked')).toHaveText('VCA 1');
    });

    // inspectorAndRouting owns lane creation and removal; this case checks the add menu.
    test('Add automation lane opens a nonempty menu', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await open_inspector_row(page, 'Automation');
        await inspector.getByRole('button', { name: /Add automation lane/i }).click();

        const menu = page.getByRole('menu');
        await expect(menu).toBeVisible({ timeout: 5000 });
        const items = menu.getByRole('menuitem');
        expect(await items.count()).toBeGreaterThan(0);
    });

    test('Can toggle Follow Chord Track', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await open_inspector_row(page, 'MIDI Output');
        const follow = inspector.getByRole('checkbox', { name: /Follow chord track/i });
        await expect(follow).not.toBeChecked();
        await follow.click();
        await expect(follow).toBeChecked();
    });

    test('Can close and reopen the inspector', async ({ page }) => {
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await expect(inspector).toBeVisible();

        await page.keyboard.press(`${MOD}+i`);
        await expect(inspector).toBeHidden();

        await page.keyboard.press(`${MOD}+i`);
        await expect(inspector).toBeVisible();
    });
});
