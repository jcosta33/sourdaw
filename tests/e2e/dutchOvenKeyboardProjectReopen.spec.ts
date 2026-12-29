import { type Page } from '@playwright/test';

import { chooseProjectDirectory } from './chosenProjectDirectory';
import { expect, test } from './e2eTest';
import { add_midi_track, launch_new_project, setupWorkspace, wait_for_workspace_ready } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const PROJECT_NAME = 'Dutch Oven keyboard round trip';

async function openDutchOven(page: Page): Promise<void> {
    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByText('Dutch Oven', { exact: false }).first().click();
    await expect(page.getByRole('region', { name: 'Dutch Oven controls' })).toBeVisible();
}

async function saveProject(page: Page): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill('Save Project');
    await page.getByRole('option', { name: /^Save ProjectSave project to local storage/ }).click();
    await expect(page.getByTitle('Unsaved changes')).toHaveCount(0);
}

test('Dutch Oven keyboard decay EQ edits survive a project reopen', async ({ page }) => {
    test.setTimeout(120_000);
    await setupWorkspace(page, { clearLocalStorage: false });
    await launch_new_project(page);
    await add_midi_track(page);
    await chooseProjectDirectory(page);

    await page.getByTestId('project-name').click();
    const projectName = page.locator('input:focus');
    await projectName.fill(PROJECT_NAME);
    await projectName.press('Enter');

    const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
    await inspector.getByRole('button', { name: 'Add device' }).click();
    await page.getByRole('menuitem', { name: /^Dutch Oven$/ }).click();
    await expect(inspector.getByRole('button', { name: /^Bypass Dutch Oven$/i })).toBeVisible();
    await openDutchOven(page);

    const panel = page.getByRole('region', { name: 'Dutch Oven controls' });
    const sections = panel.getByRole('navigation', { name: 'Dutch Oven sections' });
    const decay = sections.getByRole('button', { name: 'Decay EQ' });
    await sections.getByRole('button', { name: 'Tone' }).focus();
    await page.keyboard.press('Tab');
    await expect(decay).toBeFocused();
    await page.keyboard.press('Space');

    const freeze = panel.getByRole('button', { name: 'Freeze' });
    await freeze.focus();
    await page.keyboard.press('Space');
    await expect(freeze).toHaveAttribute('aria-pressed', 'true');
    const band = panel.getByRole('slider', { name: 'Decay EQ Mid' });
    await expect(band).toBeDisabled();

    const fdn = panel.getByRole('group', { name: 'Reverb algorithm' }).getByRole('button', { name: 'FDN 8' });
    await fdn.focus();
    await page.keyboard.press('Space');
    await expect(fdn).toHaveAttribute('aria-pressed', 'true');
    await expect(band).toBeEnabled();

    await sections.getByRole('button', { name: 'Tone' }).focus();
    await page.keyboard.press('Tab');
    await expect(decay).toBeFocused();
    await page.keyboard.press('Space');
    await band.focus();
    const initial = await band.inputValue();
    await page.keyboard.press('ArrowRight');
    await expect(band).not.toHaveValue(initial);
    const edited = await band.inputValue();
    await saveProject(page);

    await page.reload({ waitUntil: 'domcontentloaded' });
    const mode = () =>
        page.evaluate(async (name) => {
            const { projectStore } = await import('/src/modules/Project/stores/index.ts');
            const project = projectStore.value;
            if (!project || project.loading) {
                return 'pending';
            }
            if (project.initialized) {
                return project.name === name ? 'saved-active' : 'wrong-active';
            }
            return 'launch-ready';
        }, PROJECT_NAME);
    await expect.poll(mode, { timeout: 30_000 }).toMatch(/^(saved-active|launch-ready)$/);
    if ((await mode()) === 'launch-ready') {
        await page.getByRole('button', { name: `Open recent project ${PROJECT_NAME}`, exact: true }).click();
    }
    await expect.poll(mode, { timeout: 30_000 }).toBe('saved-active');
    await wait_for_workspace_ready(page);

    const tracks = page.getByRole('grid', { name: /Track list/i });
    await tracks.getByText('MIDI 1', { exact: true }).click({ position: { x: 4, y: 6 } });
    await openDutchOven(page);
    await expect(fdn).toHaveAttribute('aria-pressed', 'true');
    await decay.focus();
    await page.keyboard.press('Space');
    await expect(freeze).toHaveAttribute('aria-pressed', 'true');
    await expect(band).toHaveValue(edited);
    await band.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(band).not.toHaveValue(edited);
});
