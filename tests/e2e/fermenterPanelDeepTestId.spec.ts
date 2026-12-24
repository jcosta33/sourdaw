import { env } from 'node:process';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { test, expect } from './e2eTest';
import { launch_new_project, open_browser_instrument, PREFERENCES_STORAGE_KEY, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';

/** The Fermenter's first two macros as the project document holds them. */
async function committedMacros(page: import('@playwright/test').Page): Promise<number[] | null> {
    return page.evaluate(async (entry) => {
        const { crdt, arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
        type Tracks = NonNullable<typeof arrangement.trackStore.value>['tracks'];
        const root = crdt.getCrdtDoc<{ tracks: { tracks: Tracks } }>('root');
        const device = root?.tracks.tracks
            .flatMap((track) => [...track.devices])
            .find((candidate) => candidate.type === 'fermenter');
        const saved: { macros?: number[] } | undefined =
            device && JSON.parse(JSON.stringify(device)).deviceState?.data?.patch;
        return saved?.macros?.slice(0, 2) ?? null;
    }, ENTRY);
}

async function openFermenter(page: import('@playwright/test').Page): Promise<void> {
    const search = page.getByTestId('browser-search');
    if (!(await search.isVisible().catch(() => false))) {
        await page.getByTestId('toggle-browser').click();
    }
    await expect(search).toBeVisible();
    await search.fill('fermenter');
    // The Fermenter card must be reachable; if it is not, the panel-open
    // contract is broken and the test must fail rather than silently skip.
    const card = page.getByRole('button', { name: /^Fermenter/i }).first();
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.click();
    // Panel-mounted contract: the Close control appears once FermenterPanel
    // has rendered, so wait on it instead of a fixed delay.
    await expect(page.getByRole('button', { name: /Close Fermenter/i }).first()).toBeVisible({ timeout: 15_000 });
}

async function expectFullyPainted(locator: import('@playwright/test').Locator): Promise<void> {
    await expect
        .poll(() =>
            locator.evaluate((element) => {
                const rect = element.getBoundingClientRect();
                let left = 0;
                let top = 0;
                let right = window.innerWidth;
                let bottom = window.innerHeight;
                for (let parent = element.parentElement; parent; parent = parent.parentElement) {
                    const style = getComputedStyle(parent);
                    const bounds = parent.getBoundingClientRect();
                    if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) {
                        left = Math.max(left, bounds.left + parent.clientLeft);
                        right = Math.min(right, bounds.left + parent.clientLeft + parent.clientWidth);
                    }
                    if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
                        top = Math.max(top, bounds.top + parent.clientTop);
                        bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight);
                    }
                }
                return (
                    rect.width > 0 &&
                    rect.height > 0 &&
                    rect.left >= left - 1 &&
                    rect.right <= right + 1 &&
                    rect.top >= top - 1 &&
                    rect.bottom <= bottom + 1
                );
            })
        )
        .toBe(true);
}

test.describe('Fermenter panel deep — knobs, macros', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Fermenter Brightness macro responds to keyboard at both bounds', async ({ page }) => {
        await openFermenter(page);

        const level = page.locator('.fermenter-faceplate').getByRole('slider', { name: 'Level', exact: true });
        await expect(level).toHaveAttribute('aria-valuenow', '0.8');
        await level.scrollIntoViewIfNeeded();
        await level.press('ArrowUp');
        await expect(level).toHaveAttribute('aria-valuenow', '0.81');

        const brightness = page
            .getByRole('dialog', { name: 'Fermenter', exact: true })
            .getByRole('slider', { name: 'Brightness', exact: true });
        await expect(brightness).toBeVisible();
        await brightness.focus();
        await page.keyboard.press('End');
        await expect(brightness).toHaveAttribute('aria-valuenow', '1');
        await page.keyboard.press('Home');
        await expect(brightness).toHaveAttribute('aria-valuenow', '0');
        await page.keyboard.press('ArrowUp');
        await expect(brightness).toHaveAttribute('aria-valuenow', '0.01');

        const panel = page.locator('.fermenter-faceplate');
        // Before the switch the Oscillator tab owns the tabpanel: its Level
        // slider is present and the Effects chip is not rendered at all.
        await expect(panel.getByRole('slider', { name: 'Level', exact: true })).toBeVisible();
        await expect(panel.getByRole('button', { name: 'Dist', exact: true })).toHaveCount(0);
        // The tabs are in the window's tab row, outside the panel's own element.
        await page
            .getByRole('dialog', { name: 'Fermenter', exact: true })
            .getByRole('tab', { name: 'Effects', exact: true })
            .click();
        await expect(panel.getByRole('button', { name: 'Dist', exact: true })).toHaveAttribute('aria-pressed', 'true');
        // After the switch the Oscillator content is gone, not merely hidden.
        await expect(panel.getByRole('slider', { name: 'Level', exact: true })).toHaveCount(0);
    });

    test('Fermenter keeps patch actions and keyboard section tabs in view at the host floor', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await openFermenter(page);

        const dialog = page.getByRole('dialog', { name: 'Fermenter', exact: true });
        await dialog.getByLabel('Resize Fermenter width', { exact: true }).press('Home');
        await dialog.getByLabel('Resize Fermenter height', { exact: true }).press('Home');
        await expect
            .poll(() =>
                dialog.evaluate((element) => {
                    const { width, height } = element.getBoundingClientRect();
                    return [Math.round(width), Math.round(height)];
                })
            )
            .toEqual([320, 160]);

        for (const name of ['Show patch A', 'Show patch B', 'Presets']) {
            await expect(dialog.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
        }
        const tablist = dialog.getByRole('tablist', { name: 'Fermenter sections' });
        for (const name of ['Oscillator', 'Filter', 'Envelopes', 'Modulation', 'Effects']) {
            await expect(tablist.getByRole('tab', { name, exact: true })).toBeInViewport({ ratio: 1 });
        }

        const oscillator = tablist.getByRole('tab', { name: 'Oscillator', exact: true });
        const filter = tablist.getByRole('tab', { name: 'Filter', exact: true });
        const expectFilterSelected = async (): Promise<void> => {
            const filterPanel = page.getByRole('tabpanel', { name: 'Filter', exact: true });
            await expect(filter).toHaveAttribute('aria-selected', 'true');
            await expect(filterPanel).toBeVisible();
            await expect(filter).toHaveAttribute('id', /.+/);
            await expect(filter).toHaveAttribute('aria-controls', (await filterPanel.getAttribute('id')) ?? '');
            await expect(filterPanel).toHaveAttribute('id', /.+/);
            await expect(filterPanel).toHaveAttribute('aria-labelledby', (await filter.getAttribute('id')) ?? '');
        };

        await expect(oscillator).toHaveAttribute('aria-selected', 'true');
        await oscillator.focus();
        await page.keyboard.press('ArrowRight');
        await expect(filter).toBeFocused();
        await page.keyboard.press('Enter');
        await expectFilterSelected();

        await oscillator.click();
        await expect(oscillator).toHaveAttribute('aria-selected', 'true');
        await oscillator.focus();
        await page.keyboard.press('ArrowRight');
        await expect(filter).toBeFocused();
        await page.keyboard.press('Space');
        await expectFilterSelected();

        const spectrum = tablist.getByRole('tab', { name: 'Spectrum', exact: true });
        await page.keyboard.press('End');
        await expect(spectrum).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(spectrum).toHaveAttribute('aria-selected', 'true');
        await expect(spectrum).toBeInViewport({ ratio: 1 });
        const spectrumPanel = dialog.getByRole('tabpanel', { name: 'Spectrum', exact: true });
        await expect(spectrumPanel).toBeVisible();
        await expect(spectrumPanel.getByRole('img', { name: 'Spectrum analyzer', exact: true })).toBeVisible();

        const search = dialog.getByRole('textbox', { name: 'Search presets', exact: true });
        await dialog.getByRole('button', { name: 'Presets', exact: true }).click();
        await expect(dialog.getByRole('complementary', { name: 'Preset bench', exact: true })).toBeFocused();
        await expect(search).toBeInViewport({ ratio: 1 });
        await page.keyboard.press('Tab');
        await expect(search).toBeFocused();
    });

    test('Fermenter left and right parts share a top edge, trade the left part for presets, and stack', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await open_browser_instrument({ page, instrument: 'Fermenter' });

        const dialog = page.getByRole('dialog', { name: 'Fermenter', exact: true });
        const inspector = dialog.getByRole('region', { name: 'Fermenter inspector', exact: true });
        const presets = dialog.getByRole('complementary', { name: 'Preset bench', exact: true });
        const macros = dialog.getByRole('complementary', { name: 'Macro rig', exact: true });
        const presetsKey = dialog.getByRole('button', { name: 'Presets', exact: true });
        const bounds = async (region: import('@playwright/test').Locator) =>
            region.evaluate((element) => {
                const rect = element.getBoundingClientRect();
                return {
                    top: Math.round(rect.top),
                    bottom: Math.round(rect.bottom),
                    left: Math.round(rect.left),
                    width: Math.round(rect.width),
                };
            });

        const desktopLeft = await bounds(inspector);
        const desktopRight = await bounds(macros);
        expect(desktopRight.top).toBe(desktopLeft.top);
        expect(desktopRight.left).toBeGreaterThan(desktopLeft.left + desktopLeft.width);
        expect(desktopRight.width).toBe(364);
        // The drawn frame: x from the window's edges, y from the tab row under the window's title row.
        const frame = await bounds(dialog);
        const frameRight = frame.left + frame.width;
        const tabRow = await bounds(dialog.getByTestId('floating-device-panel-tabs'));
        const tabs = dialog.getByRole('tab');
        const firstTab = await bounds(tabs.nth(0));
        const secondTab = await bounds(tabs.nth(1));
        const firstShape = tabs.nth(0).locator('[data-slot="tab-shape"]');
        const firstShapeBounds = await bounds(firstShape);
        const body = await bounds(macros.locator('..'));
        const rightMeter = await bounds(dialog.getByRole('meter', { name: 'Right output level' }));
        expect(firstTab.left - frame.left).toBe(16);
        expect(secondTab.left - (firstTab.left + firstTab.width)).toBe(2);
        expect(firstShapeBounds.bottom - firstShapeBounds.top).toBe(26);
        await expect(tabs.nth(0)).toHaveCSS('font-size', '12.5px');
        await expect(tabs.nth(0)).toHaveCSS('font-weight', '400');
        await expect(tabs.nth(0)).toHaveCSS('line-height', '16.25px');
        await expect(firstShape).toHaveCSS('padding-left', '11px');
        expect(body.top - tabRow.top).toBe(36);
        expect(desktopLeft.top - body.top).toBe(14);
        expect(desktopLeft.left - frame.left).toBe(16);
        expect(frameRight - (desktopRight.left + desktopRight.width)).toBe(16);
        expect(desktopLeft.width).toBe(frame.width - 32 - 364 - 36);
        expect(rightMeter.left + rightMeter.width).toBe(frameRight - 16);
        // The upright divider: a 2px groove from the columns' top to the foot of the body's content.
        const divider = macros.locator('xpath=preceding-sibling::*[1]');
        const dividerBounds = await bounds(divider);
        expect(dividerBounds.width).toBe(2);
        expect(dividerBounds.top).toBe(body.top + 14);
        expect(dividerBounds.bottom).toBe(body.bottom - 16);
        await expect(divider).toHaveCSS('background-image', /^linear-gradient\(90deg,/);
        await expect(macros.locator('..')).toHaveCSS('padding-bottom', '16px');
        await expect(presets).toBeHidden();

        await presetsKey.click();
        await expect(inspector).toBeHidden();
        await expect(presets).toBeFocused();
        const openList = await bounds(presets);
        expect([openList.top, openList.left, openList.width]).toEqual([
            desktopLeft.top,
            desktopLeft.left,
            desktopLeft.width,
        ]);
        expect(await bounds(macros)).toEqual(desktopRight);

        await presets.getByPlaceholder('Search presets…').fill('no matching preset');
        await expect(presets.getByText('No presets found', { exact: true })).toBeVisible();
        const emptyRight = await bounds(macros);
        expect([emptyRight.top, emptyRight.left, emptyRight.width]).toEqual([
            desktopRight.top,
            desktopRight.left,
            desktopRight.width,
        ]);

        await page.keyboard.press('Escape');
        await expect(presets).toBeHidden();
        await expect(inspector).toBeVisible();
        await expect(dialog).toBeVisible();
        await expect(presetsKey).toBeFocused();

        await dialog.getByLabel('Resize Fermenter width', { exact: true }).press('Home');
        const narrowLeft = await bounds(inspector);
        const narrowRight = await bounds(macros);
        expect(narrowRight.left).toBe(narrowLeft.left);
        expect(narrowLeft.bottom).toBeLessThanOrEqual(narrowRight.top);
        await presetsKey.click();
        const narrowList = await bounds(presets);
        expect(narrowList.left).toBe(narrowRight.left);
        expect(narrowList.bottom).toBeLessThanOrEqual((await bounds(macros)).top);
    });

    test('Fermenter body reaches the foot of a window taller than its content', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 1200 });
        await open_browser_instrument({ page, instrument: 'Fermenter' });

        const dialog = page.getByRole('dialog', { name: 'Fermenter', exact: true });
        await dialog.getByLabel('Resize Fermenter height', { exact: true }).press('End');
        const editor = dialog.getByRole('region', { name: 'Fermenter editor controls', exact: true });
        const body = dialog.getByRole('complementary', { name: 'Macro rig', exact: true }).locator('..');

        await expect.poll(() => editor.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
        await expect
            .poll(async () => {
                const editorBox = await editor.boundingBox();
                const bodyBox = await body.boundingBox();
                return editorBox && bodyBox && Math.round(editorBox.y + editorBox.height - bodyBox.y - bodyBox.height);
            })
            .toBe(0);
    });

    test('Fermenter motion pad moves both macro knobs in one drag and one undo returns both', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await open_browser_instrument({ page, instrument: 'Fermenter' });

        const dialog = page.getByRole('dialog', { name: 'Fermenter', exact: true });
        const pad = dialog.getByRole('group', { name: 'Motion and Bright pad', exact: true });
        const brightness = dialog.getByRole('slider', { name: 'Brightness', exact: true });
        const motion = dialog.getByRole('slider', { name: 'Motion', exact: true });
        const values = async (): Promise<number[]> => [
            Number(await brightness.getAttribute('aria-valuenow')),
            Number(await motion.getAttribute('aria-valuenow')),
        ];

        await expect(brightness).toBeVisible();
        const before = await values();
        await pad.scrollIntoViewIfNeeded();
        const box = await pad.boundingBox();
        if (!box) {
            throw new Error('Expected the motion pad to have a box');
        }

        await page.mouse.move(box.x + box.width * 0.15, box.y + box.height * 0.85);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.1, { steps: 6 });
        const expectDragged = async (): Promise<void> => {
            await expect.poll(async () => (await values())[0]).toBeCloseTo(0.9, 1);
            await expect.poll(async () => (await values())[1]).toBeCloseTo(0.9, 1);
        };
        await expectDragged();
        await page.mouse.up();
        await expectDragged();
        // The knobs showed the pair before the release, so wait for the project to hold it too.
        await expect.poll(async () => (await committedMacros(page))?.[0]).toBeCloseTo(0.9, 1);
        await expect.poll(async () => (await committedMacros(page))?.[1]).toBeCloseTo(0.9, 1);

        await page.getByRole('button', { name: 'Undo', exact: true }).click();
        await expect.poll(values).toEqual(before);
    });

    test('Fermenter opens its preset list with the search field in view from a scrolled editor', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await openFermenter(page);

        const dialog = page.getByRole('dialog', { name: 'Fermenter', exact: true });
        await dialog.getByLabel('Resize Fermenter width', { exact: true }).press('Home');
        await dialog.getByLabel('Resize Fermenter height', { exact: true }).press('Home');
        const editor = dialog.getByRole('region', { name: 'Fermenter editor controls', exact: true });
        await editor.evaluate((element) => (element.scrollTop = element.scrollHeight));
        await expect.poll(() => editor.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

        await dialog.getByRole('button', { name: 'Presets', exact: true }).click();

        await expectFullyPainted(dialog.getByRole('textbox', { name: 'Search presets', exact: true }));
    });

    test('Fermenter panel close button hides the panel', async ({ page }) => {
        await openFermenter(page);

        const close = page.getByRole('button', { name: /Close Fermenter/i }).first();
        await close.click();
        // Closing unmounts the panel: the Close control is gone (a real
        // visibility flip, not a static toBeVisible on an always-present node).
        await expect(close).toHaveCount(0);
    });

    test('Fermenter Macro combobox holds a value', async ({ page }) => {
        await openFermenter(page);

        // The Macro rig combobox is always present in the mounted Fermenter
        // panel; assert it holds a value rather than its mere existence.
        const macro = page.getByRole('combobox', { name: 'Macro' });
        await expect(macro).toBeVisible({ timeout: 5000 });
        const value = await macro.inputValue();
        expect(value.length).toBeGreaterThan(0);
    });
});

test.describe('Fermenter panel workspace geometry', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page, {
            localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme: 'light' } }) }],
        });
        await launch_new_project(page);
    });

    for (const viewport of [
        { width: 1280, height: 800 },
        { width: 1680, height: 1020 },
    ]) {
        for (const preset of ['Init', 'Breadstick Pluck']) {
            test(`Fermenter workspace paints key controls at ${viewport.width} with ${preset}`, async ({ page }) => {
                await page.setViewportSize(viewport);
                await openFermenter(page);
                await expect(page.locator('html')).toHaveClass(/light/);
                const dialog = page.getByRole('dialog', { name: 'Fermenter', exact: true });
                const editor = dialog.getByRole('region', { name: 'Fermenter editor controls', exact: true });
                const inspector = dialog.getByRole('region', { name: 'Fermenter inspector', exact: true });
                const macros = dialog.getByRole('complementary', { name: 'Macro rig', exact: true });
                if (preset !== 'Init') {
                    await dialog.getByRole('button', { name: 'Presets', exact: true }).click();
                    await dialog.getByRole('textbox', { name: 'Search presets', exact: true }).fill(preset);
                    await dialog.getByRole('button', { name: preset, exact: true }).click();
                    await dialog.getByRole('button', { name: 'Close presets', exact: true }).click();
                }
                await expect(
                    dialog.getByRole('group', { name: 'Current patch', exact: true }).locator('[title]').first()
                ).toHaveAttribute('title', preset);
                // Establish initial paint before focus is allowed to scroll the editor.
                await expect.poll(() => editor.evaluate((element) => element.scrollTop)).toBe(0);
                const add = macros.getByRole('button', { name: 'Add target', exact: true });
                await expectFullyPainted(add);
                expect(
                    await add.evaluate((element) => parseFloat(getComputedStyle(element).fontSize))
                ).toBeGreaterThanOrEqual(11);
                const oscillatorTab = dialog.getByRole('tab', { name: 'Oscillator', exact: true });
                await dialog.getByRole('tab', { name: 'Spectrum', exact: true }).click();
                const output = inspector.getByRole('heading', { name: 'Output waveform', exact: true }).locator('..');
                const trace = output.locator('canvas');
                if (viewport.width === 1680) {
                    // The wide window holds the whole waveform, so nothing may scroll to show it.
                    await expectFullyPainted(trace);
                    for (const scroller of [editor, inspector]) {
                        expect(await scroller.evaluate((element) => element.scrollTop)).toBe(0);
                    }
                } else {
                    await trace.scrollIntoViewIfNeeded();
                    await expectFullyPainted(trace);
                }
                await expect
                    .poll(() =>
                        trace.evaluate((canvas) => {
                            const inspector = canvas.closest('[aria-label="Fermenter inspector"]');
                            return inspector ? canvas.getBoundingClientRect().width / inspector.clientWidth : 0;
                        })
                    )
                    .toBeGreaterThanOrEqual(0.85);
                await oscillatorTab.click();
                await editor.evaluate((element) => {
                    element.scrollTop = 0;
                });
                for (const name of ['Brightness', 'Motion']) {
                    await expectFullyPainted(macros.getByRole('slider', { name, exact: true }));
                }

                await dialog.getByLabel('Resize Fermenter width', { exact: true }).press('Home');
                await dialog.getByLabel('Resize Fermenter height', { exact: true }).press('Home');
                await expect
                    .poll(() =>
                        dialog.evaluate((element) => {
                            const { width, height } = element.getBoundingClientRect();
                            return [Math.round(width), Math.round(height)];
                        })
                    )
                    .toEqual([320, 160]);
                await expect(dialog.getByLabel('Resize Fermenter height', { exact: true })).toBeFocused();
                expect(
                    await editor.evaluate((element) => element.scrollWidth - element.clientWidth)
                ).toBeLessThanOrEqual(1);
                const search = dialog.getByRole('textbox', { name: 'Search presets', exact: true });
                await dialog.getByRole('button', { name: 'Presets', exact: true }).click();
                await expect(dialog.getByRole('complementary', { name: 'Preset bench', exact: true })).toBeFocused();
                await page.keyboard.press('Tab');
                await expect(search).toBeFocused();
                await page.keyboard.press('ControlOrMeta+A');
                await page.keyboard.type('Breadstick Pluck');
                await expect(
                    dialog.getByRole('group', { name: 'Current patch', exact: true }).locator('[title]').first()
                ).toHaveAttribute('title', preset);

                const brightness = macros.getByRole('slider', { name: 'Brightness', exact: true });
                const tabTo = async (
                    control: import('@playwright/test').Locator,
                    forbidden: import('@playwright/test').Locator[]
                ): Promise<void> => {
                    let reached = false;
                    for (let step = 0; step < 150; step++) {
                        const focus = await dialog.evaluate((element) => ({
                            inside: element.contains(document.activeElement),
                        }));
                        expect(focus.inside).toBe(true);
                        if (await control.evaluate((element) => element === document.activeElement)) {
                            reached = true;
                            break;
                        }
                        if (step > 0) {
                            for (const previous of forbidden) {
                                expect(await previous.evaluate((element) => element === document.activeElement)).toBe(
                                    false
                                );
                            }
                        }
                        await page.keyboard.press('Tab');
                    }
                    expect(reached).toBe(true);
                    await expect(control).toBeFocused();
                    await expectFullyPainted(control);
                };

                await tabTo(brightness, [search, add]);
                await page.keyboard.press('Home');
                await page.keyboard.press('ArrowUp');
                await expect(brightness).toHaveAttribute('aria-valuenow', '0.01');
                await expect(brightness).toBeFocused();
                await expectFullyPainted(brightness);
                await tabTo(add, [search, brightness]);
                await page.keyboard.press('Enter');
                await expect(macros.getByRole('combobox', { name: 'Target 2', exact: true })).toBeAttached();
                await expect(add).toBeFocused();
            });
        }
    }
});
