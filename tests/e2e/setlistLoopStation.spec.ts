import { type Locator } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test.describe('Bottom Dock — Setlist & Loop Station', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await page.getByRole('button', { name: 'Toggle bottom dock' }).click();
    });

    test.describe('Loop Station', () => {
        test.beforeEach(async ({ page }) => {
            await page.locator('#bottom-dock-tab-loopStation').click();
        });

        test('Can arm and disarm the loop station with state change', async ({ page }) => {
            const arm = page.getByRole('button', { name: 'Arm keys', exact: true });
            await expect(arm).toHaveAttribute('aria-pressed', 'false');
            await arm.click();
            await expect(arm).toHaveAttribute('aria-pressed', 'true', { timeout: 5000 });

            await arm.click();
            await expect(arm).toHaveAttribute('aria-pressed', 'false', { timeout: 5000 });
        });

        test('Arming a project with no launchable track shows the empty state and no slots grid', async ({ page }) => {
            const arm = page.getByRole('button', { name: 'Arm keys', exact: true });
            await expect(arm).toHaveAttribute('aria-pressed', 'false');
            await arm.click();
            await expect(arm).toHaveAttribute('aria-pressed', 'true', { timeout: 5000 });

            await expect(page.getByText('No tracks to loop')).toBeVisible();
            await expect(page.getByRole('grid', { name: 'Loop slots' })).toHaveCount(0);
        });

        test('Arming reveals the loop slots grid with a Create-row control', async ({ page }) => {
            // Only an audio track has a column before it holds a loop.
            await page.locator('button').filter({ hasText: 'Audio' }).filter({ hasText: 'Record or import' }).click();
            const arm = page.getByRole('button', { name: 'Arm keys', exact: true });
            await expect(arm).toHaveAttribute('aria-pressed', 'false');
            await arm.click();
            await expect(arm).toHaveAttribute('aria-pressed', 'true', { timeout: 5000 });

            // The slots grid renders once armed.
            const grid = page.getByRole('grid', { name: 'Loop slots' });
            await expect(grid).toBeVisible({ timeout: 5000 });

            // The create-row control is present and clickable.
            const create = page.getByRole('button', { name: /New slot, row/i });
            await expect(create.first()).toBeVisible();
        });

        test('Loop station has stop-all and fixed-length controls', async ({ page }) => {
            await expect(page.getByRole('button', { name: 'Stop all loops' })).toBeVisible();
            const fixed = page.getByRole('spinbutton', { name: /Fixed loop length/i });
            await expect(fixed).toBeVisible();
        });

        test('Stop all loops is clickable', async ({ page }) => {
            const stop_all = page.getByRole('button', { name: 'Stop all loops' });
            await stop_all.click();
            await page.waitForTimeout(300);
            await expect(stop_all).toBeVisible();
        });
    });

    test.describe('Setlist', () => {
        test.beforeEach(async ({ page }) => {
            await page.locator('#bottom-dock-tab-setlist').click();
        });

        // setlistLoopStationTestId owns Add and the named new item.

        test('Previous and next keys are offered once the set has songs', async ({ page }) => {
            const add = page.getByTestId('setlist-add-item');
            await add.click();
            await add.click();

            const prev = page.getByRole('button', { name: 'Previous song', exact: true });
            const next = page.getByRole('button', { name: 'Next, Song 2', exact: true });
            await expect(prev).toBeVisible();
            await expect(prev).toBeDisabled();
            await expect(next).toBeVisible();
            await expect(next).toBeEnabled();
        });

        test('Space stays with the transport after the mouse has pressed a row and a step key', async ({ page }) => {
            const add = page.getByTestId('setlist-add-item');
            await add.click();
            await add.click();
            await add.click();
            const rows = page.getByRole('grid', { name: 'Setlist items' }).getByRole('row');
            const play = page.getByTestId('transport-play');

            // 40px in is on the row's number, clear of its controls.
            await rows.nth(1).click({ position: { x: 40, y: 17 } });
            await expect(rows.nth(1)).toBeFocused();
            await page.keyboard.press('Space');
            await expect(play).toHaveAttribute('aria-label', 'Pause');

            // The press that reaches the end of the set makes the key unavailable, and lets its focus go.
            const next = page.getByRole('button', { name: /^Next, / });
            await next.click();
            await expect(next).toBeDisabled();
            await expect(next).not.toBeFocused();
            await page.keyboard.press('Space');
            await expect(play).toHaveAttribute('aria-label', 'Play');
        });

        test('Auto-advance, Count-in and Add share a second line in a narrow panel', async ({ page }) => {
            const toolbar = page.getByRole('toolbar', { name: 'Setlist' });
            const add = page.getByTestId('setlist-add-item');
            await add.click();
            await add.click();
            // A little narrower than the panel in a 900px window.
            await toolbar.evaluate((element) => element.parentElement?.style.setProperty('width', '380px'));
            await expect(toolbar).toHaveCSS('width', '380px');

            const middleOf = async (target: Locator): Promise<number> => {
                const box = await target.boundingBox();
                if (box === null) {
                    throw new Error('A toolbar part is not drawn');
                }
                return box.y + box.height / 2;
            };
            const firstLine = await middleOf(toolbar.getByRole('button', { name: 'Untitled Setlist' }));
            expect(await middleOf(toolbar.getByText('1 of 2'))).toBeCloseTo(firstLine, 0);
            expect(await middleOf(toolbar.getByText(/ remaining$/))).toBeCloseTo(firstLine, 0);

            const secondLine = await middleOf(toolbar.getByRole('button', { name: /^Auto-advance: / }));
            expect(secondLine).toBeGreaterThan(firstLine + 20);
            const countIn = toolbar.getByRole('spinbutton', { name: 'Count-in bars' });
            expect(await middleOf(countIn)).toBeCloseTo(secondLine, 0);
            const addKey = toolbar.getByRole('button', { name: 'Add setlist item' });
            expect(await middleOf(addKey)).toBeCloseTo(secondLine, 0);
        });

        test('The bar keys sit right on one line and start at the left edge once wrapped', async ({ page }) => {
            const toolbar = page.getByRole('toolbar', { name: 'Setlist' });
            const add = page.getByTestId('setlist-add-item');
            await add.click();
            await add.click();

            const boxOf = async (target: Locator) => {
                const box = await target.boundingBox();
                if (box === null) {
                    throw new Error('A toolbar part is not drawn');
                }
                return box;
            };
            const setWidth = async (width: string): Promise<void> => {
                await toolbar.evaluate(
                    (element, value) => element.parentElement?.style.setProperty('width', value),
                    width
                );
                await expect(toolbar).toHaveCSS('width', width);
            };
            const nameKey = toolbar.getByRole('button', { name: 'Untitled Setlist' });
            const autoAdvance = toolbar.getByRole('button', { name: /^Auto-advance: / });
            const addKey = toolbar.getByRole('button', { name: 'Add setlist item' });

            await setWidth('1000px');
            const bar = await boxOf(toolbar);
            const name = await boxOf(nameKey);
            const last = await boxOf(addKey);
            expect(last.y + last.height / 2).toBeCloseTo(name.y + name.height / 2, 0);
            // 6px is the bar's own side padding.
            expect(last.x + last.width).toBeCloseTo(bar.x + bar.width - 6, 0);

            // The panel of an 1100px window: too narrow for one line, too wide for the toolbar's narrow shape.
            await setWidth('595px');
            const wrapped = await boxOf(autoAdvance);
            expect(wrapped.y).toBeGreaterThan((await boxOf(nameKey)).y + 20);
            expect(wrapped.x).toBeCloseTo((await boxOf(nameKey)).x, 0);
        });

        test('A narrow panel keeps one left edge and shows the whole not-saved warning', async ({ page }) => {
            const toolbar = page.getByRole('toolbar', { name: 'Setlist' });
            const add = page.getByTestId('setlist-add-item');
            await add.click();
            await add.click();

            const boxOf = async (target: Locator) => {
                const box = await target.boundingBox();
                if (box === null) {
                    throw new Error('A panel part is not drawn');
                }
                return box;
            };
            const leftOf = async (target: Locator): Promise<number> => (await boxOf(target)).x;
            const middleOf = async (target: Locator): Promise<number> => {
                const box = await boxOf(target);
                return box.y + box.height / 2;
            };
            const nameKey = toolbar.getByRole('button', { name: 'Untitled Setlist' });
            const now = page.getByTestId('setlist-now');
            const firstRow = page.getByRole('grid', { name: 'Setlist items' }).getByRole('row').first();
            const notice = now.getByTitle(/^Setlist setup is session-only\./);
            const words = notice.locator('[aria-hidden="true"]');

            for (const width of ['380px', '260px']) {
                await toolbar.evaluate(
                    (element, value) => element.parentElement?.style.setProperty('width', value),
                    width
                );
                await expect(toolbar).toHaveCSS('width', width);

                // The name gives way, so the time left never drops to a line of its own.
                expect(await middleOf(toolbar.getByText(/ remaining$/))).toBeCloseTo(await middleOf(nameKey), 0);

                // The boxes stand on one edge, and what is written or drawn inside them on another.
                const boxEdge = await leftOf(nameKey);
                expect(await leftOf(toolbar.getByRole('button', { name: /^Auto-advance: / }))).toBeCloseTo(boxEdge, 0);
                expect(await leftOf(now)).toBeCloseTo(boxEdge, 0);
                expect(await leftOf(firstRow)).toBeCloseTo(boxEdge, 0);
                const textEdge = await leftOf(nameKey.getByText('Untitled Setlist'));
                expect(await leftOf(now.getByTitle('Song 1'))).toBeCloseTo(textEdge, 0);
                expect(await leftOf(firstRow.locator('[data-setlist-strip]'))).toBeCloseTo(textEdge, 0);

                await expect(words).toHaveText('Not saved', { useInnerText: true });
                await expect(words).toBeInViewport({ ratio: 0.99 });
                expect(await notice.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
            }
        });

        test('A hovered row keeps a readable name, clear of its keys', async ({ page }) => {
            const toolbar = page.getByRole('toolbar', { name: 'Setlist' });
            const add = page.getByTestId('setlist-add-item');
            await add.click();
            await add.click();

            const row = page.getByRole('grid', { name: 'Setlist items' }).getByRole('row').first();
            // A name short enough to fit would be narrow at every panel width.
            const longName = 'A song with a name far too long for a narrow list';
            await row.getByRole('button', { name: 'Song 1', exact: true }).click();
            await row.getByRole('textbox').fill(longName);
            await row.getByRole('textbox').press('Enter');

            const name = row.getByRole('button', { name: longName, exact: true });
            const keys = [
                row.getByRole('button', { name: 'Move up' }),
                row.getByRole('button', { name: 'Move down' }),
                row.getByRole('button', { name: `Remove ${longName}` }),
            ];
            const columns = [
                name,
                row.getByRole('button', { name: /^Duration for / }),
                row.getByRole('button', { name: `Stop after ${longName}` }),
            ];
            const boxOf = async (target: Locator) => {
                const box = await target.boundingBox();
                if (box === null) {
                    throw new Error('A row part is not drawn');
                }
                return box;
            };
            type Box = Awaited<ReturnType<typeof boxOf>>;
            // Half a pixel is left to the layout's rounding.
            const overlap = (one: Box, other: Box): boolean =>
                one.x + one.width - other.x > 0.5 &&
                other.x + other.width - one.x > 0.5 &&
                one.y + one.height - other.y > 0.5 &&
                other.y + other.height - one.y > 0.5;

            for (const width of ['380px', '595px', '780px']) {
                await toolbar.evaluate(
                    (element, value) => element.parentElement?.style.setProperty('width', value),
                    width
                );
                await expect(toolbar).toHaveCSS('width', width);
                await row.hover();
                await expect(keys[0].locator('..')).toHaveCSS('opacity', '1');

                // One line: the drawn height of a row, with nothing wrapped under the name.
                expect((await boxOf(row)).height).toBeCloseTo(34, 0);
                expect((await boxOf(name)).width).toBeGreaterThanOrEqual(72);
                for (const key of keys) {
                    const keyBox = await boxOf(key);
                    for (const column of columns) {
                        expect(overlap(keyBox, await boxOf(column))).toBe(false);
                    }
                }

                await name.click();
                await expect(row.getByRole('textbox')).toHaveValue(longName);
                await row.getByRole('textbox').press('Escape');
            }
        });

        test('The list goes under the Now strip where it has no room beside a 300px column', async ({ page }) => {
            const toolbar = page.getByRole('toolbar', { name: 'Setlist' });
            const add = page.getByTestId('setlist-add-item');
            await add.click();
            await add.click();

            const column = page.getByTestId('setlist-now').locator('..');
            const list = page.getByRole('grid', { name: 'Setlist items' });
            const nextName = page.getByRole('button', { name: 'Next, Song 2' }).getByText('Song 2', { exact: true });
            const boxOf = async (target: Locator) => {
                const box = await target.boundingBox();
                if (box === null) {
                    throw new Error('A panel part is not drawn');
                }
                return box;
            };
            const setWidth = async (width: string): Promise<void> => {
                await toolbar.evaluate(
                    (element, value) => element.parentElement?.style.setProperty('width', value),
                    width
                );
                await expect(toolbar).toHaveCSS('width', width);
            };

            for (const width of ['720px', '780px']) {
                await setWidth(width);
                const now = await boxOf(column);
                expect(now.width).toBeGreaterThanOrEqual(300);
                expect((await boxOf(list)).x).toBeGreaterThanOrEqual(now.x + now.width);
            }

            // The panel of an 1100px window.
            await setWidth('595px');
            const strip = await boxOf(column);
            const songs = await boxOf(list);
            expect(songs.y).toBeGreaterThanOrEqual(strip.y + strip.height);
            expect(songs.width).toBeCloseTo(strip.width, 0);
            await expect(nextName).toBeVisible();

            await setWidth('500px');
            await expect(nextName).toBeHidden();
        });

        // midiModSetlistDeep owns the auto-advance pressed-state change.
    });
});
