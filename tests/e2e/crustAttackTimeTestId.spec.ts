import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

// The Crust limiter's Attack *time* knob (AutoKnob → RotaryKnob in
// the default Limiter section) is a role="slider" bound to patch.attack.
// Default patch.attack is 0 (CrustPatch.ts); ArrowUp increments by the knob's
// 0.5 ms step and aria-valuenow must reflect the committed value.
test.describe('Crust attack time knob — aria-valuenow changes on keyboard input', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');

        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await inspector.getByRole('button', { name: 'Add device' }).click();
        await page.getByRole('menuitem', { name: /^Crust$/ }).click();
        await expect(inspector.getByRole('button', { name: /^Bypass Crust$/i })).toBeVisible();
        await inspector.getByText('Crust', { exact: false }).first().click();
        const section = page
            .getByRole('dialog', { name: 'Crust', exact: true })
            .getByRole('combobox', { name: 'Crust section' });
        await expect(section).toHaveValue('Limiter');
    });

    test('ArrowUp increments the attack time aria-valuenow', async ({ page }) => {
        const attackSlider = page.getByRole('slider', { name: 'Attack', exact: true });

        await expect(attackSlider).toBeVisible({ timeout: 15_000 });

        // Default patch.attack is 0 (CrustPatch.ts) → aria-valuenow "0".
        await expect(attackSlider).toHaveAttribute('aria-valuenow', '0');

        await attackSlider.press('ArrowUp');
        await expect(attackSlider).toHaveAttribute('aria-valuenow', '0.5');
    });
});
