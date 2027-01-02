import { type Page } from '@playwright/test';

import { expect } from '../e2eTest';

const MIXER_DOCK_TOGGLE_NAME = 'Mixer: toggle bottom dock';
const DOCK_TOGGLE_TIMEOUT_MS = 10_000;

/** Opens the bottom dock through the Mixer toggle if it is closed. */
export async function openBottomDock(page: Page): Promise<void> {
    const toggle = page.getByRole('button', { name: MIXER_DOCK_TOGGLE_NAME, exact: true });
    await expect(toggle).toBeVisible({ timeout: DOCK_TOGGLE_TIMEOUT_MS });
    if ((await toggle.getAttribute('aria-pressed', { timeout: DOCK_TOGGLE_TIMEOUT_MS })) !== 'true') {
        await toggle.click({ timeout: DOCK_TOGGLE_TIMEOUT_MS });
    }
    await expect(toggle).toHaveAttribute('aria-pressed', 'true', { timeout: DOCK_TOGGLE_TIMEOUT_MS });
    await expect(page.getByRole('tablist', { name: 'Bottom dock', exact: true })).toBeVisible({
        timeout: DOCK_TOGGLE_TIMEOUT_MS,
    });
}
