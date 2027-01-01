import { expect, test } from './e2eTest';
import { setupWorkspace, wait_for_workspace_ready } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

test('Gluten Stage 2 returns to its default on undo while the panel stays open', async ({ page }) => {
    test.setTimeout(120000);
    await setupWorkspace(page);
    await page.getByLabel('Sourdaw — start a project').waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Pop Song' }).click();
    await wait_for_workspace_ready(page);

    const tracks = page.getByRole('grid', { name: /Track list/i }).first();
    await tracks
        .getByRole('row')
        .filter({ hasText: /Drum Bus/i })
        .first()
        .click({ position: { x: 8, y: 8 } });
    await page.getByText('Drum Glue', { exact: false }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Gluten', exact: true });
    const thenInto = dialog.getByRole('combobox', { name: 'Then into', exact: true });
    await expect(thenInto).toHaveValue('');
    await expect(dialog.getByRole('spinbutton', { name: 'Second stage amount', exact: true })).toHaveCount(0);

    const history = page.getByRole('button', { name: 'Toggle undo history panel', exact: true });
    const initialHistory = await history.textContent();
    await thenInto.selectOption('opto');
    await expect(thenInto).toHaveValue('opto');
    await expect(dialog.getByRole('spinbutton', { name: 'Second stage amount', exact: true })).toBeVisible();
    await expect(history).not.toHaveText(initialHistory ?? '');
    const editedHistory = await history.textContent();

    await page.keyboard.press(`${MOD}+z`);
    await expect(history).toHaveText(initialHistory ?? '');
    await expect(thenInto).toHaveValue('');
    await expect(dialog.getByRole('spinbutton', { name: 'Second stage amount', exact: true })).toHaveCount(0);

    await page.keyboard.press(`${MOD}+Shift+z`);
    await expect(history).toHaveText(editedHistory ?? '');
    await expect(thenInto).toHaveValue('opto');
    await expect(dialog.getByRole('spinbutton', { name: 'Second stage amount', exact: true })).toBeVisible();
});
