import { test, expect } from './e2eTest';
import { choose_view_entry, launch_new_project, setupWorkspace, wait_for_workspace_ready } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

test.describe('Session view — slot and key layout', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);

        await page.keyboard.press(`${MOD}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
        await page.getByRole('option', { name: 'Add MIDI Track' }).click();
        const timeline = page.getByLabel('Timeline editor surface');
        await timeline.click({ button: 'right', position: { x: 300, y: 30 } });
        await page.getByRole('menuitem', { name: /Add Clip Here/i }).click();

        await page.getByRole('button', { name: 'Toggle bottom dock' }).click();
        await page.locator('#bottom-dock-tab-session').click();
    });

    test('clips and keys take their drawn sizes', async ({ page }) => {
        const clip = page.getByRole('button', { name: /^MIDI 1 scene 1 - / });
        const sceneKey = page.getByRole('button', { name: 'Launch scene 1' });
        const stopAll = page.getByRole('button', { name: 'Stop all clips' });

        await expect(clip).toBeVisible();
        expect(await clip.boundingBox()).toMatchObject({ width: 102, height: 40 });
        expect(await sceneKey.boundingBox()).toMatchObject({ width: 74, height: 40 });
        expect(await stopAll.boundingBox()).toMatchObject({ width: 74, height: 26 });
    });

    test('a focused key or clip partly under the column heads is brought into view', async ({ page }) => {
        const heads = page.getByRole('list', { name: 'Session tracks' });
        const clip = page.getByRole('button', { name: /^MIDI 1 scene 1 - / });
        const firstKey = page.getByRole('button', { name: 'Launch scene 1' });

        for (const target of [firstKey, clip]) {
            await target.blur();
            // Far enough to put the top of the first scene behind the heads, while it stays in the scroller.
            await heads.evaluate((list) => {
                list.parentElement?.parentElement?.scrollTo({ top: 30 });
            });
            const headsBox = await heads.boundingBox();
            const targetBox = await target.boundingBox();
            expect(headsBox).not.toBeNull();
            expect(targetBox).not.toBeNull();
            const headsFoot = (headsBox?.y ?? 0) + (headsBox?.height ?? 0);
            expect(targetBox?.y).toBeLessThan(headsFoot);

            await target.focus();

            const headsBoxAfter = await heads.boundingBox();
            const targetBoxAfter = await target.boundingBox();
            expect(headsBoxAfter).not.toBeNull();
            expect(targetBoxAfter).not.toBeNull();
            const headsFootAfter = (headsBoxAfter?.y ?? 0) + (headsBoxAfter?.height ?? 0);
            expect(targetBoxAfter?.y).toBeGreaterThanOrEqual(headsFootAfter);
        }
    });

    test('a focused clip partly under the scene keys is brought into view', async ({ page }) => {
        const heads = page.getByRole('list', { name: 'Session tracks' });
        const clip = page.getByRole('button', { name: /^MIDI 1 scene 1 - / });
        const firstKey = page.getByRole('button', { name: 'Launch scene 1' });

        // Narrow the grid's scroller so one column can be scrolled behind the keys.
        await page.keyboard.press(`${MOD}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
        await page.getByRole('option', { name: 'Add MIDI Track' }).click();
        await expect(heads.getByRole('listitem')).toHaveCount(2);
        await heads.evaluate((list) => {
            const scroller = list.parentElement?.parentElement;
            if (scroller) {
                scroller.style.width = '250px';
                scroller.scrollTo({ left: 40 });
            }
        });
        const keyBox = await firstKey.boundingBox();
        const keysEdge = (keyBox?.x ?? 0) + (keyBox?.width ?? 0);
        expect((await clip.boundingBox())?.x).toBeLessThan(keysEdge);

        await clip.focus();

        const keyBoxAfterFocus = await firstKey.boundingBox();
        const keysEdgeAfterFocus = (keyBoxAfterFocus?.x ?? 0) + (keyBoxAfterFocus?.width ?? 0);
        const clipBox = await clip.boundingBox();
        const scrollerBox = await heads.evaluate((list) => {
            const rect = list.parentElement?.parentElement?.getBoundingClientRect();
            return rect ? { x: rect.x, width: rect.width } : null;
        });
        expect(keyBoxAfterFocus).not.toBeNull();
        expect(clipBox).not.toBeNull();
        expect(scrollerBox).not.toBeNull();
        expect(clipBox?.x).toBeGreaterThanOrEqual(keysEdgeAfterFocus);
        expect((clipBox?.x ?? 0) + (clipBox?.width ?? 0)).toBeLessThanOrEqual(
            (scrollerBox?.x ?? 0) + (scrollerBox?.width ?? 0)
        );

        const readScrollLeft = (): Promise<number> =>
            heads.evaluate((list) => {
                const scroller = list.parentElement?.parentElement;
                if (!scroller) {
                    throw new Error('Session grid scroller not found');
                }
                return scroller.scrollLeft;
            });

        await heads.evaluate((list) => {
            list.parentElement?.parentElement?.scrollTo({ left: 40 });
        });
        await firstKey.focus();
        expect(await readScrollLeft()).toBe(40);

        for (let step = 0; step < 16; step += 1) {
            await page.keyboard.press('Tab');
            const activeLabel = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '');
            if (activeLabel.startsWith('MIDI 1 scene 1 - ')) {
                break;
            }
        }
        await expect(clip).toBeFocused();
        const keyBoxAfterTab = await firstKey.boundingBox();
        const keysEdgeAfterTab = (keyBoxAfterTab?.x ?? 0) + (keyBoxAfterTab?.width ?? 0);
        const tabClipBox = await clip.boundingBox();
        const tabScrollerBox = await heads.evaluate((list) => {
            const rect = list.parentElement?.parentElement?.getBoundingClientRect();
            return rect ? { x: rect.x, width: rect.width } : null;
        });
        expect(keyBoxAfterTab).not.toBeNull();
        expect(tabClipBox).not.toBeNull();
        expect(tabScrollerBox).not.toBeNull();
        expect(tabClipBox?.x).toBeGreaterThanOrEqual(keysEdgeAfterTab);
        expect((tabClipBox?.x ?? 0) + (tabClipBox?.width ?? 0)).toBeLessThanOrEqual(
            (tabScrollerBox?.x ?? 0) + (tabScrollerBox?.width ?? 0)
        );

        const scrollLeftAtClip = await readScrollLeft();
        for (let step = 0; step < 16; step += 1) {
            await page.keyboard.press('Shift+Tab');
            const activeLabel = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '');
            if (activeLabel === 'Launch scene 1') {
                break;
            }
        }
        await expect(firstKey).toBeFocused();
        expect(await readScrollLeft()).toBe(scrollLeftAtClip);
    });

    test('a focused clip clears pinned headers and scene keys at 200% zoom', async ({ page }) => {
        const heads = page.getByRole('list', { name: 'Session tracks' });
        const clip = page.getByRole('button', { name: /^MIDI 1 scene 1 - / });
        const firstKey = page.getByRole('button', { name: 'Launch scene 1' });

        await page.keyboard.press(`${MOD}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
        await page.getByRole('option', { name: 'Add MIDI Track' }).click();
        await expect(heads.getByRole('listitem')).toHaveCount(2);

        await page.evaluate(() => {
            document.documentElement.style.zoom = '2';
        });
        try {
            await heads.evaluate((list) => {
                const scroller = list.parentElement?.parentElement;
                if (scroller) {
                    scroller.style.width = '250px';
                    scroller.scrollTo({ left: 40, top: 30 });
                }
            });

            const keyBox = await firstKey.boundingBox();
            const keysEdge = (keyBox?.x ?? 0) + (keyBox?.width ?? 0);
            const headsBox = await heads.boundingBox();
            const headsFoot = (headsBox?.y ?? 0) + (headsBox?.height ?? 0);
            const occludedBox = await clip.boundingBox();
            expect(occludedBox?.x).toBeLessThan(keysEdge);
            expect(occludedBox?.y).toBeLessThan(headsFoot);

            await clip.focus();

            const keyBoxAfter = await firstKey.boundingBox();
            const keysEdgeAfter = (keyBoxAfter?.x ?? 0) + (keyBoxAfter?.width ?? 0);
            const headsBoxAfter = await heads.boundingBox();
            const headsFootAfter = (headsBoxAfter?.y ?? 0) + (headsBoxAfter?.height ?? 0);
            const clearBox = await clip.boundingBox();
            const scrollerBox = await heads.evaluate((list) => {
                const rect = list.parentElement?.parentElement?.getBoundingClientRect();
                return rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
            });
            expect(keyBoxAfter).not.toBeNull();
            expect(headsBoxAfter).not.toBeNull();
            expect(clearBox).not.toBeNull();
            expect(scrollerBox).not.toBeNull();
            expect(clearBox?.x).toBeGreaterThanOrEqual(keysEdgeAfter);
            expect(clearBox?.y).toBeGreaterThanOrEqual(headsFootAfter);
            expect((clearBox?.x ?? 0) + (clearBox?.width ?? 0)).toBeLessThanOrEqual(
                (scrollerBox?.x ?? 0) + (scrollerBox?.width ?? 0)
            );
            expect((clearBox?.y ?? 0) + (clearBox?.height ?? 0)).toBeLessThanOrEqual(
                (scrollerBox?.y ?? 0) + (scrollerBox?.height ?? 0)
            );
        } finally {
            await page.evaluate(() => {
                document.documentElement.style.zoom = '';
            });
        }
    });
});

test.describe('Session view — clip launcher', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await page.getByLabel('Sourdaw — start a project').waitFor({ state: 'visible' });
        await page.getByRole('button', { name: 'EDM' }).click();
        await wait_for_workspace_ready(page);
    });

    test('enabling Session + Arrangement dual view shows session grid', async ({ page }) => {
        await choose_view_entry(page, 'toggle-dual-view');
        await page.waitForTimeout(500);

        // Scene launch buttons should appear.
        const scene1 = page.getByRole('button', { name: 'Launch scene 1' });
        await expect(scene1).toBeVisible({ timeout: 5000 });
    });

    test('session view shows 8 scene launch buttons', async ({ page }) => {
        await choose_view_entry(page, 'toggle-dual-view');
        await page.waitForTimeout(500);

        for (let i = 1; i <= 8; i += 1) {
            const scene = page.getByRole('button', { name: `Launch scene ${i}` });
            await expect(scene).toBeVisible({ timeout: 5000 });
        }
    });

    test('clicking a scene launch button does not crash', async ({ page }) => {
        await choose_view_entry(page, 'toggle-dual-view');
        await page.waitForTimeout(500);

        const scene1 = page.getByRole('button', { name: 'Launch scene 1' });
        await scene1.click();
        await page.waitForTimeout(300);

        // The transport should still be functional.
        await expect(page.getByTestId('transport-play')).toBeVisible();
    });

    test('disabling dual view hides session grid', async ({ page }) => {
        await choose_view_entry(page, 'toggle-dual-view');
        await page.waitForTimeout(500);

        // Scene buttons visible.
        await expect(page.getByRole('button', { name: 'Launch scene 1' })).toBeVisible();

        // Disable.
        await choose_view_entry(page, 'toggle-dual-view');
        await page.waitForTimeout(500);

        // Scene buttons should be gone.
        await expect(page.getByRole('button', { name: 'Launch scene 1' })).not.toBeVisible();
    });

    test('session view coexists with transport controls', async ({ page }) => {
        await choose_view_entry(page, 'toggle-dual-view');
        await page.waitForTimeout(500);

        await expect(page.getByRole('button', { name: 'Launch scene 1' })).toBeVisible();
        await expect(page.getByTestId('transport-play')).toBeVisible();
        await expect(page.getByTestId('transport-stop')).toBeVisible();
    });
});
