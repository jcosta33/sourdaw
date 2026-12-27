import { type Page } from '@playwright/test';

import { test, expect } from './e2eTest';
import { setupWorkspace, wait_for_workspace_ready } from './e2eUtils';

// The "Drum Bus" track and its Gluten device "Drum Glue" come from the Pop Song
// template (the EDM template carries no Gluten device on main). Same open path
// as deviceKnobKeyboardTestId.spec.ts: select the track, click the device entry.
async function openGlutenPanel(page: Page): Promise<void> {
    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    const drumBus = trackList
        .getByRole('row')
        .filter({ hasText: /Drum Bus/i })
        .first();
    await drumBus.click({ position: { x: 8, y: 8 } });

    await page.getByText('Drum Glue', { exact: false }).first().click();
    // The panel mounts named knobs as role="slider".
    await expect(page.getByRole('slider', { name: 'Threshold' })).toBeVisible({ timeout: 10_000 });
}

// The Presets rail header renders a live "<n> ready" LED driven by the filtered
// preset list, so its text is the panel's own computed match count.
async function readyCount(page: Page): Promise<number> {
    const led = page.getByText(/^\d+ ready$/, { exact: true });
    const text = await led.textContent();
    if (text === null) {
        throw new Error('Gluten preset readiness LED not found');
    }
    return Number(text.trim().split(' ')[0]);
}

test.describe('Gluten panel — preset search filtering', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await page.getByLabel('Sourdaw — start a project').waitFor({ state: 'visible' });
        await page.locator('#launch-from-template').click();
        await page.getByRole('button', { name: 'Pop Song' }).click();
        await wait_for_workspace_ready(page);
        await openGlutenPanel(page);
    });

    test('opens each task with primary controls and live readouts retained', async ({ page }) => {
        const dialog = page.getByRole('dialog', { name: 'Gluten', exact: true });
        const sections = dialog.getByRole('group', { name: 'Gluten editor sections' });
        await expect(sections.getByRole('button', { name: 'Dynamics' })).toHaveAttribute('aria-pressed', 'true');
        const threshold = dialog.getByRole('slider', { name: 'Threshold', exact: true });
        const before = await threshold.getAttribute('aria-valuenow');
        if (before === null) {
            throw new Error('The Threshold control must expose its current value');
        }
        await expect(dialog.getByRole('slider', { name: 'Attack', exact: true })).toBeVisible();
        const meter = dialog.getByRole('meter', { name: /gain reduction meter/ });
        const tasks = [
            { name: 'Detector', role: 'button', control: 'PEAK' },
            { name: 'Sidechain', role: 'slider', control: 'SC HPF' },
            { name: 'Routing', role: 'button', control: 'Dual mono' },
            { name: 'Advanced', role: 'button', control: '4×' },
            { name: 'Presets', role: 'searchbox', control: 'Search Gluten presets' },
        ] as const;
        for (const { name, role, control } of tasks) {
            await sections.getByRole('button', { name, exact: true }).press('Enter');
            await expect(dialog.getByRole(role, { name: control, exact: true })).toBeVisible();
            await expect(threshold).toHaveAttribute('aria-valuenow', before);
            await expect(meter).toBeVisible();
        }
        await sections.getByRole('button', { name: 'Dynamics' }).click();
        await expect(dialog.getByRole('slider', { name: 'Stage 2', exact: true })).toBeVisible();
    });

    test('narrow query drops the preset count and clearing restores it', async ({ page }) => {
        await page
            .getByRole('group', { name: 'Gluten editor sections' })
            .getByRole('button', { name: 'Presets' })
            .click();
        const search = page.getByLabel('Search Gluten presets');
        await expect(search).toBeVisible();

        const baseline = await readyCount(page);
        expect(baseline).toBeGreaterThan(3);

        // "Opto" matches exactly the three Opto presets (Opto Vocal, Opto
        // Leveler, Opto Limiter); everything else drops out of the list.
        await search.fill('Opto');
        await expect.poll(() => readyCount(page)).toBe(3);
        await expect(page.getByRole('button', { name: /Opto Vocal/ })).toBeVisible();
        await expect(page.getByRole('button', { name: /Bus Glue/ })).toBeHidden();

        await search.fill('');
        await expect.poll(() => readyCount(page)).toBe(baseline);
        await expect(page.getByRole('button', { name: /Bus Glue/ })).toBeVisible();
    });

    test('aligns the wide surfaces and reaches controls through one scroller at the host floor', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const dialog = page.getByRole('dialog', { name: 'Gluten', exact: true });
        const panelBody = dialog.getByTestId('floating-device-panel-body');
        const workspace = panelBody.getByRole('region', { name: 'Gluten workspace', exact: true });
        const primary = workspace.getByRole('region', { name: 'Compressor controls', exact: true });
        const signal = workspace.getByRole('region', { name: 'Signal', exact: true });

        await expect
            .poll(async () => {
                const a = await primary.boundingBox();
                const b = await signal.boundingBox();
                return (
                    a !== null &&
                    b !== null &&
                    b.x >= a.x + a.width &&
                    Math.abs(a.y - b.y) < 1 &&
                    Math.abs(a.y + a.height - b.y - b.height) < 1
                );
            })
            .toBe(true);
        const sections = dialog.getByRole('group', { name: 'Gluten editor sections' });
        await sections.getByRole('button', { name: 'Sidechain' }).click();

        await dialog.getByLabel('Resize Gluten width', { exact: true }).press('Home');
        await dialog.getByLabel('Resize Gluten height', { exact: true }).press('Home');
        await expect
            .poll(() => dialog.evaluate((element) => Math.round(element.getBoundingClientRect().width)))
            .toBe(320);
        await expect
            .poll(() => dialog.evaluate((element) => Math.round(element.getBoundingClientRect().height)))
            .toBe(160);

        await sections.getByRole('button', { name: 'Dynamics' }).press('Enter');
        await expect
            .poll(async () => {
                const a = await primary.boundingBox();
                const b = await signal.boundingBox();
                return a !== null && b !== null && b.y >= a.y + a.height;
            })
            .toBe(true);

        for (const surface of [panelBody, workspace]) {
            await expect.poll(() => surface.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
        }
        await expect.poll(() => panelBody.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
        await expect.poll(() => workspace.evaluate((element) => element.scrollTop)).toBe(0);
        const presets = sections.getByRole('button', { name: 'Presets', exact: true });
        await expect(presets).toBeInViewport();
        await presets.focus();
        await page.keyboard.press('Tab');
        await expect(workspace).toBeFocused();
        await page.keyboard.press('PageDown');
        await expect.poll(() => workspace.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

        const sidechain = sections.getByRole('button', { name: 'Sidechain' });
        await sidechain.press('Enter');
        await expect(sidechain).toHaveAttribute('aria-pressed', 'true');
        const filter = workspace.getByRole('slider', { name: 'SC HPF', exact: true });
        await filter.focus();
        await expect(filter).toBeFocused();
        await filter.hover();
        await expect(filter).toBeInViewport({ ratio: 0.9 });
        await expect.poll(() => panelBody.evaluate((element) => element.scrollTop)).toBe(0);
    });
});
