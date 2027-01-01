import { type Page, type TestInfo } from '@playwright/test';

import {
    getBrowserAiWebGpuHardwareRequirement,
    probeBrowserWebGpuHardware,
    requireBrowserWebGpuHardware,
} from './browserAiHardware';
import { expect, test } from './e2eTest';
import { launch_new_project_via_ui, setupWorkspace } from './e2eUtils';

/**
 * The admitted half of the AI availability contract.
 *
 * `aiAndCollabFinal`, `chatComposerTestId`, and `llmBadgeDownload` each branch
 * on this browser's WebGPU admission, and the general Chromium matrix runs
 * without hardware, so only their refused branch executes there. These
 * assertions are the admitted branch, and this file is in the hardware leg's
 * `testMatch` so `browserAiWebGpuHardware: 'required'` makes a runner without a
 * core non-fallback adapter fail here rather than skip. Nothing in this file may
 * be reached by a runner that has no adapter.
 */

async function admitsHardwareWebGpu(page: Page, testInfo: TestInfo): Promise<boolean> {
    const hardware = await probeBrowserWebGpuHardware(page);
    await testInfo.attach('webgpu-hardware-probe', {
        body: JSON.stringify(hardware),
        contentType: 'application/json',
    });
    if (getBrowserAiWebGpuHardwareRequirement(testInfo.project.metadata) === 'required') {
        requireBrowserWebGpuHardware(hardware);
    }
    return hardware.status === 'supported';
}

test('offers browser model onboarding once a WebGPU device is admitted', async ({ page }, testInfo) => {
    // Matches the sibling admission proof: this leg's first navigation pays
    // Vite's cold transform before the launch screen can be observed.
    test.setTimeout(180_000);
    await setupWorkspace(page);
    // This leg owns the first hardware/Vite cold compilation.
    await launch_new_project_via_ui(page, { firstPaintTimeoutMs: 90_000 });

    if (!(await admitsHardwareWebGpu(page, testInfo))) {
        return;
    }

    // The AI status is in the command field's opened window.
    await page.getByTestId('prompt-input').click();
    await expect(page.getByText('AI unavailable', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Load AI', exact: true }).click();

    // Model rows are buttons named "<display> <size> <use>", so each carries
    // its download size in GB.
    const rows = page.getByRole('group', { name: 'Local models' }).getByRole('button');
    await expect(rows.nth(0)).toBeVisible({ timeout: 10_000 });
    expect(await rows.filter({ hasText: /GB/ }).count()).toBeGreaterThan(1);

    // The download key's label is the per-model contract: it names the
    // selected model, so selecting a row retitles it.
    const downloadButton = page.getByRole('button', { name: /Download and load /i });
    await expect(downloadButton).toHaveText(/Download and load Standard/);

    // A row is picked by its name alone: the name is the only element whose whole text is the
    // display name, while a use line may contain it as a substring ("project" holds "Pro").
    // Strict mode makes a second match fail rather than pick a row silently.
    const pro = rows.filter({ has: page.getByText('Pro', { exact: true }) });
    await pro.click();
    await expect(downloadButton).toHaveText(/Download and load Pro/);

    const standard = rows.filter({ has: page.getByText('Standard', { exact: true }) });
    await standard.click();
    await expect(downloadButton).toHaveText(/Download and load Standard/);

    const light = rows.filter({ has: page.getByText('Light', { exact: true }) });
    await light.click();
    await expect(downloadButton).toHaveText(/Download and load Light/);

    // Tab has to reach each row: focusing one from script would not show it is in the tab order.
    await light.focus();
    await page.keyboard.press('Tab');
    await expect(standard).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(standard).toHaveAttribute('aria-pressed', 'true');
    await expect(downloadButton).toHaveText(/Download and load Standard/);

    await page.keyboard.press('Shift+Tab');
    await expect(light).toBeFocused();
    await page.keyboard.press('Space');
    await expect(light).toHaveAttribute('aria-pressed', 'true');
    await expect(standard).toHaveAttribute('aria-pressed', 'false');

    await expect(page.getByText(/Downloads and verifies this model/i)).toBeVisible();
});

test('enables the chat composer once a WebGPU device is admitted', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    await setupWorkspace(page);
    await launch_new_project_via_ui(page);

    if (!(await admitsHardwareWebGpu(page, testInfo))) {
        return;
    }

    const toggle = page.getByRole('button', { name: 'Agent: toggle AI chat panel', exact: true });
    await toggle.click();
    await expect(page.getByRole('log', { name: 'Chat conversation' })).toBeVisible();

    const input = page.getByRole('textbox', { name: 'Chat message input', exact: true });
    await expect(input).toBeEnabled();
    const panel = page.getByRole('complementary', { name: 'Agent', exact: true });
    // Nothing is loaded yet, so the model key reads None on an admitted device too.
    await expect(panel.getByRole('button', { name: 'Model: None', exact: true })).toBeVisible();
    await expect(panel.getByText('Checking…', { exact: true })).toHaveCount(0);
    await expect(input).toHaveAttribute('placeholder', 'Ask, or say what to change');
});
