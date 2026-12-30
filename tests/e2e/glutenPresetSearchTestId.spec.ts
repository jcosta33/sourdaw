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

// The preset list prints "<n> presets" beside its search field, driven by the
// filtered list, so its text is the panel's own computed match count.
async function readyCount(page: Page): Promise<number> {
    const count = page.getByText(/^\d+ presets?$/, { exact: true });
    const text = await count.textContent();
    if (text === null) {
        throw new Error('Gluten preset count not found');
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
        const sections = dialog.getByRole('tablist', { name: 'Gluten editor sections' });
        await expect(sections.getByRole('tab', { name: 'Dynamics' })).toHaveAttribute('aria-selected', 'true');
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
        ] as const;
        for (const { name, role, control } of tasks) {
            await sections.getByRole('tab', { name, exact: true }).press('Enter');
            await expect(dialog.getByRole(role, { name: control, exact: true })).toBeVisible();
            await expect(threshold).toHaveAttribute('aria-valuenow', before);
            await expect(meter).toBeVisible();
        }

        const presets = dialog.getByRole('button', { name: 'Presets', exact: true });
        await presets.press('Enter');
        const list = page.getByRole('dialog', { name: 'Gluten presets', exact: true });
        await expect(list.getByRole('searchbox', { name: 'Search Gluten presets', exact: true })).toBeVisible();
        await expect(threshold).toHaveAttribute('aria-valuenow', before);
        await expect(meter).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(list).toBeHidden();
        await expect(presets).toBeFocused();

        await sections.getByRole('tab', { name: 'Dynamics' }).click();
        await expect(dialog.getByRole('combobox', { name: 'Then into', exact: true })).toBeVisible();
    });

    test('narrow query drops the preset count and clearing restores it', async ({ page }) => {
        await page
            .getByRole('dialog', { name: 'Gluten', exact: true })
            .getByRole('button', { name: 'Presets', exact: true })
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

    test('stands the content and the preset slot on the window’s inner edge', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const dialog = page.getByRole('dialog', { name: 'Gluten', exact: true });
        const content = dialog.getByRole('region', { name: 'Gluten dynamics overview', exact: true });
        const insets = async (): Promise<number[]> => {
            const window = await dialog.boundingBox();
            const box = await content.boundingBox();
            if (window === null || box === null) {
                return [];
            }
            return [box.x - window.x, window.x + window.width - box.x - box.width].map(Math.round);
        };

        await expect.poll(insets).toEqual([16, 16]);

        // 400px: the title row takes two lines, and the window still has room for the full edge.
        const widthHandle = dialog.getByLabel('Resize Gluten width', { exact: true });
        await widthHandle.press('Home');
        for (let step = 0; step < 8; step += 1) {
            await widthHandle.press('ArrowRight');
        }
        await expect
            .poll(() => dialog.evaluate((element) => Math.round(element.getBoundingClientRect().width)))
            .toBe(400);

        await expect.poll(insets).toEqual([16, 16]);
        const preset = dialog.getByRole('group', { name: 'Preset', exact: true });
        await expect
            .poll(async () => {
                const window = await dialog.boundingBox();
                const slot = await preset.boundingBox();
                return window === null || slot === null ? null : Math.round(slot.x - window.x);
            })
            .toBe(16);
    });

    for (const viewport of [
        { width: 1280, height: 800 },
        { width: 1680, height: 1020 },
    ]) {
        test.describe(`opened in a ${viewport.width} × ${viewport.height} app`, () => {
            // Set before the window opens, which takes its size from the room there is.
            test.use({ viewport });

            test('shows the curve, the meters and the timing controls without scrolling', async ({ page }) => {
                const dialog = page.getByRole('dialog', { name: 'Gluten', exact: true });
                const workspace = dialog.getByRole('region', { name: 'Gluten workspace', exact: true });
                const readings = workspace.getByLabel('Meter readings', { exact: true });
                const thenInto = workspace.getByRole('combobox', { name: 'Then into', exact: true });
                const parts = {
                    curve: workspace.getByRole('img', { name: 'Gluten compressor transfer curve', exact: true }),
                    needle: workspace.getByRole('meter', { name: /gain reduction meter/ }),
                    levels: workspace.getByRole('img', { name: 'Level before and after, with reduction below' }),
                    amount: workspace.getByRole('slider', { name: 'Amount', exact: true }),
                    range: workspace.getByRole('slider', { name: 'Range', exact: true }),
                    ratio: workspace.getByRole('slider', { name: 'Ratio', exact: true }),
                    attack: workspace.getByRole('slider', { name: 'Attack', exact: true }),
                    release: workspace.getByRole('slider', { name: 'Release', exact: true }),
                    autoRelease: workspace.getByRole('button', { name: 'Auto release', exact: true }),
                    autoGain: workspace.getByRole('button', { name: 'Auto gain', exact: true }),
                    thenInto,
                };

                // The readings stand over the foot of the workspace, so what is in sight ends where they begin.
                const hidden = async (): Promise<string[]> => {
                    const view = await workspace.boundingBox();
                    const foot = await readings.boundingBox();
                    const names: string[] = [];
                    for (const [name, part] of Object.entries(parts)) {
                        const box = await part.boundingBox();
                        const inSight =
                            view !== null &&
                            foot !== null &&
                            box !== null &&
                            box.x >= view.x &&
                            box.y >= view.y &&
                            box.x + box.width <= view.x + view.width &&
                            box.y + box.height <= foot.y;
                        if (!inSight) {
                            names.push(name);
                        }
                    }
                    return names;
                };

                await expect.poll(hidden).toEqual([]);
                expect(await workspace.evaluate((element) => element.scrollTop)).toBe(0);
                await expect(thenInto).toBeEnabled();
            });

            test('keeps the second-stage amount in view when a second stage is chosen', async ({ page }) => {
                const dialog = page.getByRole('dialog', { name: 'Gluten', exact: true });
                const workspace = dialog.getByRole('region', { name: 'Gluten workspace', exact: true });
                const readings = workspace.getByLabel('Meter readings', { exact: true });
                const thenInto = workspace.getByRole('combobox', { name: 'Then into', exact: true });
                const fet = thenInto.locator('option[value="fet"]');
                await thenInto.selectOption((await fet.isDisabled()) ? 'vca' : 'fet');
                const amount = workspace.getByRole('spinbutton', { name: 'Second stage amount', exact: true });

                await expect
                    .poll(async () => {
                        const view = await workspace.boundingBox();
                        const foot = await readings.boundingBox();
                        const box = await amount.boundingBox();
                        return (
                            view !== null &&
                            foot !== null &&
                            box !== null &&
                            box.x >= view.x &&
                            box.y >= view.y &&
                            box.x + box.width <= view.x + view.width &&
                            box.y + box.height <= foot.y
                        );
                    })
                    .toBe(true);
                await expect.poll(() => workspace.evaluate((element) => element.scrollTop)).toBe(0);
            });
        });
    }

    test('aligns the wide surfaces and reaches controls through one scroller at the host floor', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        const dialog = page.getByRole('dialog', { name: 'Gluten', exact: true });
        const panelBody = dialog.getByTestId('floating-device-panel-body');
        const workspace = panelBody.getByRole('region', { name: 'Gluten workspace', exact: true });
        const primary = workspace.getByRole('region', { name: 'Compressor controls', exact: true });
        const curve = workspace.getByRole('region', { name: 'Curve', exact: true });
        const curveScreen = workspace.getByRole('img', { name: 'Gluten compressor transfer curve', exact: true });
        const types = workspace.getByRole('group', { name: 'Primary topology', exact: true });
        const levels = workspace.getByRole('img', {
            name: 'Level before and after, with reduction below',
            exact: true,
        });

        await expect
            .poll(async () => {
                const column = await curve.boundingBox();
                const controls = await primary.boundingBox();
                const left = await curveScreen.boundingBox();
                const top = await types.boundingBox();
                const bottom = await levels.boundingBox();
                return (
                    column !== null &&
                    controls !== null &&
                    left !== null &&
                    top !== null &&
                    bottom !== null &&
                    controls.x >= column.x + column.width &&
                    top.x >= left.x + left.width &&
                    bottom.x >= left.x + left.width &&
                    Math.abs(left.y - top.y) < 1 &&
                    Math.abs(left.y + left.height - bottom.y - bottom.height) < 1
                );
            })
            .toBe(true);
        // Checked before anything takes the focus, so no focus move can have scrolled the key into view.
        await expect(dialog.getByRole('button', { name: 'Presets', exact: true })).toBeInViewport();
        const sections = dialog.getByRole('tablist', { name: 'Gluten editor sections' });
        await sections.getByRole('tab', { name: 'Sidechain' }).click();

        await dialog.getByLabel('Resize Gluten width', { exact: true }).press('Home');
        await dialog.getByLabel('Resize Gluten height', { exact: true }).press('Home');
        await expect
            .poll(() => dialog.evaluate((element) => Math.round(element.getBoundingClientRect().width)))
            .toBe(320);
        await expect
            .poll(() => dialog.evaluate((element) => Math.round(element.getBoundingClientRect().height)))
            .toBe(160);

        await sections.getByRole('tab', { name: 'Dynamics' }).press('Enter');
        await expect
            .poll(async () => {
                const column = await curve.boundingBox();
                const controls = await primary.boundingBox();
                return column !== null && controls !== null && controls.y >= column.y + column.height;
            })
            .toBe(true);

        for (const surface of [panelBody, workspace]) {
            await expect.poll(() => surface.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
        }
        await expect.poll(() => panelBody.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
        await expect.poll(() => workspace.evaluate((element) => element.scrollTop)).toBe(0);
        const presets = dialog.getByRole('button', { name: 'Presets', exact: true });
        await presets.focus();
        await expect(presets).toBeInViewport();
        // Five tabs overflow this width, so the strip's right arrow is the last stop before the workspace.
        const lastStripStop = dialog.getByRole('button', { name: 'Scroll tabs right', exact: true });
        await lastStripStop.focus();
        await page.keyboard.press('Tab');
        await expect(workspace).toBeFocused();
        const beforePageDown = await workspace.evaluate((element) => element.scrollTop);
        await page.keyboard.press('PageDown');
        await expect.poll(() => workspace.evaluate((element) => element.scrollTop)).toBeGreaterThan(beforePageDown);

        const sidechain = sections.getByRole('tab', { name: 'Sidechain' });
        await sidechain.press('Enter');
        await expect(sidechain).toHaveAttribute('aria-selected', 'true');
        const filter = workspace.getByRole('slider', { name: 'SC HPF', exact: true });
        await filter.focus();
        await expect(filter).toBeFocused();
        await filter.hover();
        await expect(filter).toBeInViewport({ ratio: 0.9 });
        await expect.poll(() => panelBody.evaluate((element) => element.scrollTop)).toBe(0);
    });

    test('brings a tab chosen again back into view, and keeps Auto gain keyboard-operable, at the host floor', async ({
        page,
    }) => {
        const dialog = page.getByRole('dialog', { name: 'Gluten', exact: true });
        const panelBody = dialog.getByTestId('floating-device-panel-body');
        const workspace = panelBody.getByRole('region', { name: 'Gluten workspace', exact: true });
        const scrollTop = (): Promise<number> => workspace.evaluate((element) => element.scrollTop);
        await dialog.getByLabel('Resize Gluten width', { exact: true }).press('Home');
        await dialog.getByLabel('Resize Gluten height', { exact: true }).press('Home');
        await expect
            .poll(() => dialog.evaluate((element) => Math.round(element.getBoundingClientRect().height)))
            .toBe(160);

        const sections = dialog.getByRole('tablist', { name: 'Gluten editor sections' });
        const sidechain = sections.getByRole('tab', { name: 'Sidechain' });
        const filter = workspace.getByRole('slider', { name: 'SC HPF', exact: true });
        const filterStartsInView = async (): Promise<boolean> => {
            const view = await workspace.boundingBox();
            const box = await filter.boundingBox();
            return view !== null && box !== null && box.y >= view.y - 1 && box.y < view.y + view.height;
        };
        await sidechain.press('Enter');
        await workspace.focus();
        await page.keyboard.press('Home');
        await expect.poll(scrollTop).toBe(0);
        expect(await filterStartsInView()).toBe(false);

        await sidechain.press('Enter');

        await expect.poll(filterStartsInView).toBe(true);
        expect(await scrollTop()).toBeGreaterThan(0);

        await sections.getByRole('tab', { name: 'Dynamics' }).press('Enter');
        const autoGain = workspace.getByRole('button', { name: 'Auto gain', exact: true });
        await autoGain.focus();
        await expect(autoGain).toBeFocused();
        await expect(autoGain).not.toHaveAttribute('aria-disabled', 'true');
        const pressed = await autoGain.getAttribute('aria-pressed');
        await autoGain.press('Space');
        await expect(autoGain).toHaveAttribute('aria-pressed', pressed === 'true' ? 'false' : 'true');
        await expect(autoGain).toBeFocused();
        await expect(autoGain).toBeInViewport({ ratio: 0.9 });
        await expect.poll(() => panelBody.evaluate((element) => element.scrollTop)).toBe(0);
    });

    test('keeps the second-stage amount visible and keyboard-operable at the host floor', async ({ page }) => {
        const dialog = page.getByRole('dialog', { name: 'Gluten', exact: true });
        const workspace = dialog.getByRole('region', { name: 'Gluten workspace', exact: true });
        const sections = dialog.getByRole('tablist', { name: 'Gluten editor sections' });
        const thenInto = workspace.getByRole('combobox', { name: 'Then into', exact: true });
        await dialog.getByLabel('Resize Gluten width', { exact: true }).press('Home');
        await dialog.getByLabel('Resize Gluten height', { exact: true }).press('Home');
        await expect
            .poll(() => dialog.evaluate((element) => Math.round(element.getBoundingClientRect().height)))
            .toBe(160);

        await thenInto.focus();
        const fet = thenInto.locator('option[value="fet"]');
        await thenInto.selectOption((await fet.isDisabled()) ? 'vca' : 'fet');
        const amount = workspace.getByRole('spinbutton', { name: 'Second stage amount', exact: true });
        const amountInWorkspace = async (): Promise<boolean> => {
            const view = await workspace.boundingBox();
            const box = await amount.boundingBox();
            return (
                view !== null &&
                box !== null &&
                box.x >= view.x &&
                box.y >= view.y &&
                box.x + box.width <= view.x + view.width &&
                box.y + box.height <= view.y + view.height
            );
        };

        await expect(amount).toBeVisible();
        await expect.poll(amountInWorkspace).toBe(true);
        await thenInto.focus();
        await page.keyboard.press('Tab');
        await expect(amount).toBeFocused();
        const beforeChoice = await amount.getAttribute('aria-valuenow');
        await page.keyboard.press('ArrowDown');
        await expect.poll(() => amount.getAttribute('aria-valuenow')).not.toBe(beforeChoice);

        const dynamics = sections.getByRole('tab', { name: 'Dynamics', exact: true });
        await dynamics.press('Enter');
        await expect(dynamics).toHaveAttribute('aria-selected', 'true');
        await expect.poll(amountInWorkspace).toBe(true);

        const sidechain = sections.getByRole('tab', { name: 'Sidechain', exact: true });
        await sidechain.press('Enter');
        await expect(sidechain).toHaveAttribute('aria-selected', 'true');
        await sidechain.press('Enter');
        await expect.poll(amountInWorkspace).toBe(true);

        await thenInto.focus();
        await page.keyboard.press('Tab');
        await expect(amount).toBeFocused();
        const beforeReveal = await amount.getAttribute('aria-valuenow');
        await page.keyboard.press('ArrowUp');
        await expect.poll(() => amount.getAttribute('aria-valuenow')).not.toBe(beforeReveal);
    });
});
