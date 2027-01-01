import { type Page } from '@playwright/test';

import { test, expect } from './e2eTest';
import { choose_view_entry, launch_new_project, setupWorkspace } from './e2eUtils';

async function openPreferencesAi(page: Page): Promise<void> {
    await choose_view_entry(page, 'toggle-preferences');
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: 'AI', exact: true }).click();
    await expect(dialog.getByRole('combobox', { name: 'AI execution backend' })).toBeVisible();
}

test.describe('Preferences — AI execution backend', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('browser persists an explicit Browser WebLLM preference', async ({ page }) => {
        const dialog = page.getByRole('dialog');
        await openPreferencesAi(page);

        const backend = dialog.getByRole('combobox', { name: 'AI execution backend' });
        const options = backend.locator('option');
        await expect(options).toHaveCount(2);
        await expect(backend).toHaveValue('auto');
        await expect(options).toHaveText(['Automatic', 'Browser WebLLM']);
        await expect(backend).toHaveAccessibleDescription(
            'Automatic uses WebLLM in this browser only. Local models answer questions in chat; select a hosted provider explicitly to edit the project.'
        );

        await backend.selectOption('webllm');
        await expect(backend).toHaveValue('webllm');

        await dialog.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(dialog).toHaveCount(0);

        await openPreferencesAi(page);
        await expect(dialog.getByRole('combobox', { name: 'AI execution backend' })).toHaveValue('webllm');
    });
});
