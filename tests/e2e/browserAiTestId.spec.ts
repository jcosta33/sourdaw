import { expect, test } from './e2eTest';
import { choose_view_entry, close_view_menu, launch_new_project, open_view_menu, setupWorkspace } from './e2eUtils';

test.describe('Generate and chat panels', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Generate and chat can stay open together; closing Generate leaves chat', async ({ page }) => {
        const generate = page.getByTestId('toggle-generate');
        const chat = page.getByRole('button', { name: 'Agent: toggle AI chat panel', exact: true });
        const patternsSearch = page.getByRole('textbox', { name: 'Search MIDI patterns' });
        const chatLog = page.getByRole('log', { name: 'Chat conversation' });

        await open_view_menu(page);
        await expect(generate).toHaveAttribute('aria-checked', 'false');
        await expect(patternsSearch).toHaveCount(0);

        await choose_view_entry(page, 'toggle-generate');
        await open_view_menu(page);
        await expect(generate).toHaveAttribute('aria-checked', 'true');
        await close_view_menu(page);
        await expect(patternsSearch).toBeVisible();

        await chat.click();
        await expect(chat).toHaveAttribute('aria-pressed', 'true');
        await expect(chatLog).toBeVisible();
        await expect(patternsSearch).toBeVisible();

        await choose_view_entry(page, 'toggle-generate');
        await open_view_menu(page);
        await expect(generate).toHaveAttribute('aria-checked', 'false');
        await close_view_menu(page);
        await expect(patternsSearch).toHaveCount(0);
        await expect(chatLog).toBeVisible();
    });
});
