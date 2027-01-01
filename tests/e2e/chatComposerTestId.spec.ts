import { type Page } from '@playwright/test';

import { probeBrowserWebGpuHardware } from './browserAiHardware';
import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

async function openChatPanel(page: Page): Promise<void> {
    const toggle = page.getByRole('button', { name: 'Agent: toggle AI chat panel', exact: true });
    await expect(toggle).not.toHaveAttribute('aria-pressed', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('log', { name: 'Chat conversation' })).toBeVisible();
}

test.describe('Chat composer', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
        await openChatPanel(page);
    });

    // The composer reports whether a browser-local backend is admitted,
    // and admission requires a WebGPU device. The expectation is read from
    // Chromium's own adapter rather than assumed of the runner, so both the
    // unavailable and available branches are real assertions. The composer
    // itself stays enabled either way: it is disabled only while generating, so
    // deterministic commands run without a model. The general matrix has no
    // adapter and therefore proves the unavailable branch; the available branch
    // is proven on the hardware leg, and runs here as well on a developer
    // machine with a GPU.
    test('reports local AI admission state and closes on toggle', async ({ page }, testInfo) => {
        const input = page.getByRole('textbox', { name: 'Chat message input', exact: true });
        await expect(input).toBeVisible();

        const hardware = await probeBrowserWebGpuHardware(page);
        await testInfo.attach('webgpu-hardware-probe', {
            body: JSON.stringify(hardware),
            contentType: 'application/json',
        });

        const panel = page.getByRole('complementary', { name: 'Agent', exact: true });
        const modelKey = panel.getByRole('button', { name: 'Model: None', exact: true });
        if (hardware.status === 'unavailable') {
            // The Model slot reads Checking while detection is still running,
            // so the settled reading is what distinguishes a refused backend
            // from an unfinished probe. The composer stays enabled because
            // deterministic commands run without a model — `disabled` is
            // `isGenerating` alone.
            await expect(modelKey).toBeVisible();
            await expect(input).toHaveAttribute('placeholder', 'No AI model is ready');
            await expect(input).toBeEnabled();
        } else {
            await expect(input).toBeEnabled();
            // Nothing is loaded yet, so an admitted device still reads None.
            await expect(modelKey).toBeVisible();
            await expect(panel.getByText('Checking…', { exact: true })).toHaveCount(0);
            await expect(input).toHaveAttribute('placeholder', 'Ask, or say what to change');
        }

        const toggle = page.getByRole('button', { name: 'Agent: toggle AI chat panel', exact: true });
        await toggle.click();
        await expect(toggle).not.toHaveAttribute('aria-pressed', 'true');
        await expect(input).toHaveCount(0);
        await expect(page.getByRole('log', { name: 'Chat conversation' })).toHaveCount(0);
    });
});
