import { expect, test } from './e2eTest';
import { setupWorkspace, wait_for_workspace_ready } from './e2eUtils';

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
    const secondStageAmount = dialog.getByRole('spinbutton', { name: 'Second stage amount', exact: true });
    const undoButton = page.getByTestId('transport-undo');
    const redoButton = page.getByTestId('transport-redo');

    await expect(thenInto).toHaveValue('');
    await expect(secondStageAmount).toHaveCount(0);
    await expect(undoButton).toBeDisabled();

    await thenInto.selectOption('opto');
    await expect(thenInto).toHaveValue('opto');
    await expect(secondStageAmount).toBeVisible();
    await expect(undoButton).toBeEnabled();

    await undoButton.click();
    await expect(thenInto).toHaveValue('');
    await expect(secondStageAmount).toHaveCount(0);
    await expect(redoButton).toBeEnabled();

    await redoButton.click();
    await expect(thenInto).toHaveValue('opto');
    await expect(secondStageAmount).toBeVisible();
});
