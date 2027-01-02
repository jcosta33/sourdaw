import { observeDevice } from '../../scripts/desktopEditorFamilyDrive';
import { freshFamilyObservations } from '../../scripts/desktopEditorFamilyEvidence';
import { readyWorkspaceControls } from '../../scripts/desktopFermenterDrive';
import { STEP_TIMEOUT_MS } from '../../scripts/packagedAppSession';

import { test, expect } from './e2eTest';
import { add_midi_track, launch_new_project, setupWorkspace } from './e2eUtils';

test.describe('Device Panels & Inspector', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Can expand a chain device into its panel and interact with a core parameter', async ({ page }) => {
        // Add a new Audio track so the inspector device chain is available.
        const addAudioButton = page
            .locator('button')
            .filter({ hasText: 'Audio' })
            .filter({ hasText: 'Record or import' });
        await addAudioButton.waitFor({ state: 'visible' });
        await addAudioButton.click();

        // Insert a Grinder (effect with a custom expanded panel) into the track chain.
        const addDeviceButton = page.getByLabel('Add device');
        await expect(addDeviceButton).toBeVisible();
        await addDeviceButton.click();

        const grinderItem = page.getByRole('menuitem', { name: /Grinder/i });
        await grinderItem.waitFor({ state: 'visible' });
        await grinderItem.click();

        // The device card lands in the chain — its bypass control proves it exists.
        const grinderBypass = page.getByRole('button', { name: 'Bypass Grinder' });
        await expect(grinderBypass).toBeVisible();

        // Click the device card to open its expanded panel.
        const inspector = page.getByRole('complementary', { name: 'Inspector panel', exact: true });
        const grinderCard = inspector.getByText('Grinder', { exact: true });
        await grinderCard.click();

        // The expanded panel mounts inside the floating device editor, which exposes a
        // "Close Grinder" control — a stable hook that the panel is open.
        const closePanel = page.getByRole('button', { name: 'Close Grinder' });
        await expect(closePanel).toBeVisible();

        const gain = page.getByRole('slider', { name: 'Gain', exact: true });
        await expect(gain).toBeVisible();
        await expect(gain).toHaveAttribute('aria-valuenow', '5');
        await gain.press('ArrowDown');
        await expect(gain).toHaveAttribute('aria-valuenow', '4.9');

        const ampTab = page.getByRole('button', { name: 'Amp', exact: true });
        await expect(ampTab).toBeVisible();
        await ampTab.click();

        // The Amp section surfaces the tone-stack response readout.
        await expect(page.getByLabel('Tone stack response')).toBeVisible();

        // The preset search box is a labelled core control of the panel — drive it
        // and assert the value round-trips through React state.
        const presetSearch = page.getByLabel('Search Grinder presets');
        await expect(presetSearch).toBeVisible();
        await presetSearch.fill('clean');
        await expect(presetSearch).toHaveValue('clean');

        // Close the panel and confirm it tears down.
        await closePanel.click();
        await expect(closePanel).not.toBeVisible();
    });

    for (const device of ['Toaster', 'Gluten', 'Bacteria'] as const) {
        test(`packaged family observer reaches ${device} controls and restores opener focus`, async ({ page }) => {
            const row = freshFamilyObservations().devices.find((entry) => entry.device === device);
            if (!row) {
                throw new Error(`Missing packaged observer route for ${device}`);
            }
            if (device !== 'Toaster') {
                await add_midi_track(page);
            }
            const browser = page.getByRole('complementary', { name: 'Browser panel', exact: true });
            const inspector = page.getByRole('complementary', { name: 'Inspector panel', exact: true });
            const playback = page.getByRole('group', { name: 'Playback controls', exact: true });
            await readyWorkspaceControls(page, browser, playback);
            if (!(await inspector.isVisible())) {
                await page.getByRole('button', { name: 'Toggle inspector', exact: true }).click();
            }

            page.setDefaultTimeout(STEP_TIMEOUT_MS);
            await observeDevice(browser, inspector, row);

            expect(row.phase).toBe('focus-returned');
            expect(row.failure).toBeNull();
        });
    }

    test('Can toggle the Inspector panel', async ({ page }) => {
        // Add a new Audio track to populate the inspector
        const addAudioButton = page
            .locator('button')
            .filter({ hasText: 'Audio' })
            .filter({ hasText: 'Record or import' });
        await addAudioButton.waitFor({ state: 'visible' });
        await addAudioButton.click();

        // The inspector button might be disabled or have different states if no track is selected,
        // but creating a track usually selects it automatically.
        const inspectorToggle = page.getByRole('button', { name: 'Toggle inspector' });
        await expect(inspectorToggle).toBeVisible();

        // Ensure it's not open by default (if the workspace starts with it closed)
        const isPressed = await inspectorToggle.getAttribute('aria-pressed');
        if (isPressed !== 'true') {
            await inspectorToggle.click();
        }

        // Verify the Inspector surface opens
        const inspectorPanel = page.getByLabel('Inspector panel');
        await expect(inspectorPanel).toBeVisible();

        const colorDisclosure = inspectorPanel.getByRole('button', { name: /Role and Color/ });
        await expect(colorDisclosure).toHaveAttribute('aria-expanded', 'false');
        await colorDisclosure.focus();
        await colorDisclosure.press('Enter');
        await expect(colorDisclosure).toHaveAttribute('aria-expanded', 'true');
        await expect(inspectorPanel.getByText('Color', { exact: true })).toBeVisible();

        const steelBlue = inspectorPanel.getByRole('button', { name: 'Set color steel blue', exact: true });
        const mutedCoral = inspectorPanel.getByRole('button', { name: 'Set color muted coral', exact: true });
        const colorSwatch = (await steelBlue.getAttribute('aria-pressed')) === 'true' ? mutedCoral : steelBlue;
        await expect(colorSwatch).toHaveAttribute('aria-pressed', 'false');
        await colorSwatch.focus();
        await colorSwatch.press('Space');
        await expect(colorSwatch).toHaveAttribute('aria-pressed', 'true');

        // Close the panel
        await inspectorToggle.click();
        await expect(inspectorPanel).not.toBeVisible();
    });
});
