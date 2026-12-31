import { expect, test } from './e2eTest';
import { launch_new_project, open_view_menu, setupWorkspace } from './e2eUtils';
import { open_inspector_row } from './helpers/inspectorRows';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

test.describe('Template Filtering and Loading', () => {
    test('Template grid filters by category correctly', async ({ page }) => {
        await setupWorkspace(page);
        const launch_screen = page.getByLabel('Sourdaw — start a project');
        await launch_screen.waitFor({ state: 'visible' });

        await expect(page.getByRole('region', { name: 'Create a project' })).toBeVisible();

        await expect(page.getByRole('button', { name: 'EDM' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Cinematic' })).toBeVisible();

        await page.getByRole('tab', { name: 'Film', exact: true }).click();

        await expect(page.getByRole('button', { name: 'Cinematic' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'EDM' })).toBeHidden();
    });

    test('Demo grid shows Nebula Drift', async ({ page }) => {
        test.setTimeout(60000);
        await setupWorkspace(page);
        const launch_screen = page.getByLabel('Sourdaw — start a project');
        await launch_screen.waitFor({ state: 'visible' });

        await page.getByRole('tab', { name: 'Demos', exact: true }).click();
        await expect(page.getByRole('button', { name: /Nebula Drift/i })).toBeVisible();
        await expect(page.getByRole('button', { name: 'EDM' })).toBeHidden();
    });
});

test.describe('Session + Arrangement View', () => {
    test('the Session beside Arrangement entry is clickable', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        const toggle = page.getByTestId('toggle-dual-view');
        await open_view_menu(page);
        await expect(toggle).toBeVisible();
        await toggle.click();
        await page.waitForTimeout(500);
        await open_view_menu(page);
        await expect(toggle).toBeVisible();
    });
});

test.describe('Device Panel — Show/Hide', () => {
    test('Can open device panel by clicking synth in inspector', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        // `getByText('Synth').first()` resolved to the track-role `<option
        // value="synth">` above the rack, which is not clickable. The rack card
        // is the real control, and selecting it swaps the inspector to the
        // device detail view: `builtin-synth` has no custom UI, so
        // `TrackDevicesSection` calls `onSelectDevice` instead of opening a
        // plugin panel.
        const synth_card = inspector.locator('[data-testid^="device-card-"]').filter({ hasText: 'Synth' });
        await expect(synth_card).toHaveCount(1);

        const back_to_track = inspector.getByRole('button', { name: 'Back to track' });
        await expect(back_to_track).toHaveCount(0);

        await synth_card.click();

        // The detail view is false before the click and true after — the
        // transport toolbar this case used to assert is visible either way.
        await expect(back_to_track).toBeVisible();
        await expect(inspector.getByRole('heading', { name: 'Synth' })).toBeVisible();

        const header = inspector.getByTestId('device-inspector-header');
        const viewport = inspector.locator('[data-slot="scroll-area-viewport"]');
        await expect
            .poll(() => viewport.evaluate((element) => element.scrollHeight - element.clientHeight))
            .toBeGreaterThan(0);
        await viewport.evaluate((element) => {
            element.scrollTop = element.scrollHeight;
        });
        await expect
            .poll(async () => {
                const headerBox = await header.boundingBox();
                const viewportBox = await viewport.boundingBox();
                if (!headerBox || !viewportBox) {
                    throw new Error('Expected the device header and inspector viewport');
                }
                return Math.abs(headerBox.y - viewportBox.y);
            })
            .toBeLessThanOrEqual(1);
    });
});

test.describe('Device Bypass from Inspector', () => {
    test('Bypass and enable synth via inspector buttons', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        const bypass = inspector.getByRole('button', { name: /Bypass Synth/i });
        await bypass.click();
        await expect(inspector.getByRole('button', { name: /Enable Synth/i })).toBeVisible({ timeout: 5000 });

        await inspector.getByRole('button', { name: /Enable Synth/i }).click();
        await expect(inspector.getByRole('button', { name: /Bypass Synth/i })).toBeVisible({ timeout: 5000 });
    });
});

test.describe('Track Color Picker', () => {
    test('Track color buttons are present in inspector', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await open_inspector_row(page, 'Role and Color');
        const colors = inspector.getByRole('button', { name: /Set color/i });
        const count = await colors.count();
        expect(count).toBeGreaterThan(0);
    });
});

test.describe('Inspector — MIDI FX Slots', () => {
    test('MIDI FX section shows add buttons', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        // A MIDI track inspector always renders the MIDI Effects row.
        await open_inspector_row(page, 'MIDI Effects');
        await expect(inspector.getByText('MIDI FX')).toBeVisible({ timeout: 5000 });
        await expect(inspector.getByRole('button', { name: '+ ARP' })).toBeVisible();
    });
});

test.describe('Inspector — VCA Track', () => {
    test('VCA track creation selects the new track', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await open_inspector_row(page, 'VCA group');
        await inspector.getByRole('button', { name: /Create VCA track/i }).click();

        const vca_select = inspector.getByRole('combobox', { name: 'VCA track' });
        await expect(vca_select).toBeVisible();
        await expect(vca_select.locator('option:checked')).toHaveText('VCA 1');
    });
});

test.describe('Inspector — Follow Chord Track', () => {
    test('Follow chord track checkbox toggles', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await open_inspector_row(page, 'MIDI Output');
        const follow = inspector.getByRole('checkbox', { name: /Follow chord track/i });
        await expect(follow).not.toBeChecked();
        await follow.click();
        await expect(follow).toBeChecked();
    });
});

test.describe('Inspector — Close and Reopen', () => {
    test('Inspector can be closed and reopened', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await expect(inspector).toBeVisible();

        await page.keyboard.press(`${MOD}+i`);
        await expect(inspector).toBeHidden();

        await page.keyboard.press(`${MOD}+i`);
        await expect(inspector).toBeVisible();
    });
});

test.describe('Status Bar Deep', () => {
    test('Output level shows dB text', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        const status = page.getByRole('contentinfo', { name: 'Application status' });
        const out = status.getByTestId('status-level');
        await expect(out).toContainText('dB');
        const text = await out.textContent();
        expect(text).toMatch(/dB|inf|-|∞/i);
    });

    test('Status bar shows engine text or indicator', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        const status = page.getByRole('contentinfo', { name: 'Application status' });
        await expect(status).toBeVisible();
    });
});

test.describe('Playhead Display', () => {
    test('Playhead position shows initial bar position', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);

        const playhead = page.getByRole('button', { name: /Playhead position/i });
        await expect(playhead).toBeVisible();
        await expect(playhead).toContainText('1');
    });
});

test.describe('Automation View Toggle', () => {
    test('Show Automation shortcut opens and selects the Automation dock tab', async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');
        const dockToggle = page.getByTestId('toggle-bottom-dock');
        if ((await dockToggle.getAttribute('aria-pressed')) !== 'true') {
            await dockToggle.click();
        }
        await page
            .getByRole('tablist', { name: 'Bottom dock' })
            .getByRole('tab', { name: 'Editor', exact: true })
            .click();
        const automationTab = page
            .getByRole('tablist', { name: 'Bottom dock' })
            .getByRole('tab', { name: 'Automation', exact: true });
        await expect(automationTab).not.toHaveAttribute('aria-selected', 'true');
        await dockToggle.click();
        await expect(dockToggle).toHaveAttribute('aria-pressed', 'false');
        await page.locator('#main-content').click();
        await page.keyboard.press(`${MOD}+Shift+a`);
        await expect(dockToggle).toHaveAttribute('aria-pressed', 'true');
        await expect(automationTab).toBeVisible();
        await expect(automationTab).toHaveAttribute('aria-selected', 'true');
        await expect(page.getByRole('tabpanel', { name: 'Automation' })).toBeVisible();
    });
});
