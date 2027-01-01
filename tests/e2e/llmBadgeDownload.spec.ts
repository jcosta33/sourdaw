import { probeBrowserWebGpuHardware } from './browserAiHardware';
import { test, expect } from './e2eTest';
import { choose_view_entry, launch_new_project, setupWorkspace } from './e2eUtils';

// The LlmStatusBadge is the first AI touch for browser users, and what it may
// offer is decided by WebGPU admission: model onboarding when a device is
// admitted, nothing to click when it is not. The expectation is read from
// Chromium's own adapter, outside Sourdaw's capability detection, so the badge
// cannot satisfy this spec by agreeing with its own report. The general matrix
// has no adapter and therefore proves only the withheld branch; the onboarding
// branch is proven on the hardware leg, and runs here as well on a developer
// machine with a GPU. Per-model labels also have deterministic component
// coverage.
test.describe('LlmStatusBadge — model download affordances', () => {
    test('offers model onboarding only when this browser admits a WebGPU device', async ({ page }, testInfo) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);

        const hardware = await probeBrowserWebGpuHardware(page);
        await testInfo.attach('webgpu-hardware-probe', {
            body: JSON.stringify(hardware),
            contentType: 'application/json',
        });

        // The AI status is in the command field's opened window.
        await page.getByTestId('prompt-input').click();

        if (hardware.status === 'unavailable') {
            const unavailable = page.getByText('AI unavailable', { exact: true });
            await expect(unavailable).toBeVisible();
            await expect(unavailable).toHaveAttribute('title', 'No configured AI backend is available');
            await expect(page.getByRole('button', { name: 'Load AI', exact: true })).toHaveCount(0);
            await expect(page.getByRole('button', { name: /Download and load /i })).toHaveCount(0);
        } else {
            await page.getByRole('button', { name: 'Load AI', exact: true }).click();

            // Model rows are buttons named "<display> <size> <use>"; each row
            // carries its download size in GB.
            const rows = page.getByRole('group', { name: 'Local models' }).getByRole('button');
            await expect(rows.nth(0)).toBeVisible({ timeout: 10_000 });
            expect(await rows.filter({ hasText: /GB/ }).count()).toBeGreaterThan(1);
            await expect(page.getByRole('button', { name: /Download and load /i })).toHaveText(
                /Download and load Standard/
            );
            await expect(page.getByText(/Downloads and verifies this model/i)).toBeVisible();
        }

        // Preferences states the privacy boundary of the automatic backend in
        // both cases: nothing leaves this browser unless a provider is chosen.
        await choose_view_entry(page, 'toggle-preferences');
        const dialog = page.getByRole('dialog');
        await dialog.getByRole('button', { name: 'AI', exact: true }).click();
        await expect(dialog.getByRole('combobox', { name: 'AI execution backend' })).toHaveAccessibleDescription(
            'Automatic uses WebLLM in this browser only. Local models answer questions in chat; select a hosted provider explicitly to edit the project.'
        );
    });
});
