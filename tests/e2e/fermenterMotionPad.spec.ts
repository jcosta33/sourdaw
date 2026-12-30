import { env } from 'node:process';

import { type CDPSession, type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

const ENTRY = isBuiltE2eShardRun(env) ? '/e2e/persisted-hydration.js' : '/tests/e2e/persistedHydrationEntry.ts';

/** The Fermenter as the project document holds it, and how many edits history holds. */
async function readProject(page: Page) {
    return page.evaluate(async (entry) => {
        const { arrangement, crdt, command }: typeof import('./persistedHydrationEntry') = await import(entry);
        type Tracks = NonNullable<typeof arrangement.trackStore.value>['tracks'];
        const root = crdt.getCrdtDoc<{ tracks: { tracks: Tracks } }>('root');
        const device = root?.tracks.tracks
            .flatMap((track) => [...track.devices])
            .find((candidate) => candidate.type === 'fermenter');
        if (!device) {
            throw new Error('The project holds no Fermenter');
        }
        const patch = device.deviceState?.data.patch;
        let macros: number[] | null = null;
        if (patch && typeof patch === 'object' && 'macros' in patch && Array.isArray(patch.macros)) {
            macros = patch.macros.slice(0, 2).map(Number);
        }
        return {
            device: JSON.stringify(device),
            macros,
            edits: command.captureUndoHistory().past.length,
        };
    }, ENTRY);
}

function fermenter(page: Page) {
    const dialog = page.getByRole('dialog', { name: 'Fermenter', exact: true });
    const pad = dialog.getByRole('group', { name: 'Motion and Bright pad', exact: true });
    const brightness = dialog.getByRole('slider', { name: 'Brightness', exact: true });
    const motion = dialog.getByRole('slider', { name: 'Motion', exact: true });
    const knobs = async (): Promise<number[]> => [
        Number(await brightness.getAttribute('aria-valuenow')),
        Number(await motion.getAttribute('aria-valuenow')),
    ];
    return { dialog, pad, brightness, motion, knobs };
}

/** The page point of a pair of macro values on the pad. */
async function pointOn(pad: Locator, x: number, y: number): Promise<{ x: number; y: number }> {
    const box = await pad.boundingBox();
    if (!box) {
        throw new Error('Expected the motion pad to have a box');
    }
    return { x: box.x + box.width * x, y: box.y + box.height * (1 - y) };
}

async function holdDrag(page: Page, pad: Locator, x: number, y: number): Promise<void> {
    const from = await pointOn(pad, 0.2, 0.2);
    const to = await pointOn(pad, x, y);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 6 });
}

/** The red, green and blue the screen paints at one point of the page. */
async function colourAt(page: Page, point: { x: number; y: number }): Promise<number[]> {
    const png = await page.screenshot({ clip: { x: point.x, y: point.y, width: 1, height: 1 } });
    return page.evaluate(async (data) => {
        const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const context = new OffscreenCanvas(1, 1).getContext('2d');
        if (!context) {
            throw new Error('Expected a canvas to read the pixel with');
        }
        context.drawImage(image, 0, 0);
        return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    }, png.toString('base64'));
}

async function expectPair(read: () => Promise<number[] | null>, x: number, y: number): Promise<void> {
    await expect.poll(async () => (await read())?.[0]).toBeCloseTo(x, 1);
    await expect.poll(async () => (await read())?.[1]).toBeCloseTo(y, 1);
}

/**
 * A cancelled drag returns the project to its held values; this waits past the frame that lands
 * them, then a next drag shows the pad can still write.
 */
async function expectRestoredAndWritable(page: Page, resting: Awaited<ReturnType<typeof readProject>>): Promise<void> {
    const { pad } = fermenter(page);
    await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => window.setTimeout(resolve, 250)))
    );
    expect(await readProject(page)).toEqual(resting);
    await holdDrag(page, pad, 0.3, 0.6);
    await page.mouse.up();
    await expectPair(async () => (await readProject(page)).macros, 0.3, 0.6);
    expect((await readProject(page)).edits).toBe(resting.edits);
}

async function touch(
    session: CDPSession,
    type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
    point?: { x: number; y: number }
): Promise<void> {
    await session.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
}

async function swipe(session: CDPSession, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
    await touch(session, 'touchStart', from);
    for (let step = 1; step <= 8; step++) {
        await touch(session, 'touchMove', {
            x: from.x + ((to.x - from.x) * step) / 8,
            y: from.y + ((to.y - from.y) * step) / 8,
        });
    }
}

test.describe('Fermenter motion pad', () => {
    test.use({ hasTouch: true });

    test.beforeEach(async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Fermenter' });
        const { pad, brightness } = fermenter(page);
        await expect(brightness).toBeVisible();
        await pad.scrollIntoViewIfNeeded();
    });

    test('one drag writes both macros to the project and adds nothing to history', async ({ page }) => {
        const { pad, knobs } = fermenter(page);
        const before = await readProject(page);

        await holdDrag(page, pad, 0.9, 0.8);
        await expectPair(knobs, 0.9, 0.8);
        const during = await readProject(page);
        expect(during.macros?.[0]).toBeCloseTo(0.9, 1);
        expect(during.macros?.[1]).toBeCloseTo(0.8, 1);
        expect(during.edits).toBe(before.edits);
        await page.mouse.up();

        await expectPair(async () => (await readProject(page)).macros, 0.9, 0.8);
        expect((await readProject(page)).edits).toBe(before.edits);
        await expectPair(knobs, 0.9, 0.8);
    });

    test('a second drag straight after a release writes its own pair', async ({ page }) => {
        const { pad, knobs } = fermenter(page);
        const before = await readProject(page);

        await holdDrag(page, pad, 0.9, 0.8);
        await page.mouse.up();
        await holdDrag(page, pad, 0.3, 0.6);
        await expectPair(knobs, 0.3, 0.6);
        await page.mouse.up();

        await expectPair(async () => (await readProject(page)).macros, 0.3, 0.6);
        expect((await readProject(page)).edits).toBe(before.edits);
    });

    test('losing the pointer capture cancels the drag and returns its held values', async ({ page }) => {
        const { pad, knobs } = fermenter(page);
        const before = await readProject(page);
        const knobsBefore = await knobs();

        await holdDrag(page, pad, 0.9, 0.8);
        await expectPair(knobs, 0.9, 0.8);
        // The mouse is pointer 1 in Chromium.
        await pad.evaluate((element) => element.releasePointerCapture(1));
        // The browser delivers the lost capture ahead of the next pointer event.
        const next = await pointOn(pad, 0.5, 0.5);
        await page.mouse.move(next.x, next.y);

        await expect.poll(knobs).toEqual(knobsBefore);
        await page.mouse.up();
        await expectRestoredAndWritable(page, before);
    });

    test('a click beside the centre of the dot changes nothing', async ({ page }) => {
        const { pad, knobs } = fermenter(page);
        const untouched = await readProject(page);

        // A press elsewhere does move the dot, so the click below has something to leave alone.
        const elsewhere = await pointOn(pad, 0.8, 0.3);
        await page.mouse.click(elsewhere.x, elsewhere.y);
        await expectPair(async () => (await readProject(page)).macros, 0.8, 0.3);
        const before = await readProject(page);
        expect(before.edits).toBe(untouched.edits);
        const knobsBefore = await knobs();
        const dot = await pad.locator('[data-pad-puck]').boundingBox();
        if (!dot) {
            throw new Error('Expected the pad dot to have a box');
        }

        await page.mouse.click(dot.x + dot.width / 2 + 4, dot.y + dot.height / 2);

        // Read the knobs first: the check below ends with a drag of its own, which moves them.
        await expect.poll(knobs).toEqual(knobsBefore);
        await expectRestoredAndWritable(page, before);
    });

    test('Escape during a drag cancels it and leaves the window open', async ({ page }) => {
        const { dialog, pad, knobs } = fermenter(page);
        const before = await readProject(page);
        const knobsBefore = await knobs();

        await holdDrag(page, pad, 0.9, 0.8);
        await expectPair(knobs, 0.9, 0.8);
        await page.keyboard.press('Escape');

        // The window first: once it has closed there are no knobs left to read.
        await expect(dialog).toBeVisible();
        await expect.poll(knobs).toEqual(knobsBefore);
        await page.mouse.up();
        await expectRestoredAndWritable(page, before);
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
    });

    test('a cancelled touch returns the held values', async ({ page }) => {
        const { pad, knobs } = fermenter(page);
        const before = await readProject(page);
        const knobsBefore = await knobs();
        const session = await page.context().newCDPSession(page);

        await swipe(session, await pointOn(pad, 0.2, 0.2), await pointOn(pad, 0.9, 0.8));
        await expectPair(knobs, 0.9, 0.8);
        await touch(session, 'touchCancel');

        await expect.poll(knobs).toEqual(knobsBefore);
        await expectRestoredAndWritable(page, before);
    });

    test('an edit from the keyboard during a drag survives later samples and the release', async ({ page }) => {
        const { pad, brightness, knobs } = fermenter(page);
        const before = await readProject(page);

        await holdDrag(page, pad, 0.9, 0.8);
        await expectPair(knobs, 0.9, 0.8);
        // Pressing on the pad takes focus, so the knob is focused while the drag is held.
        await brightness.focus();
        await page.keyboard.press('Home');
        await expect.poll(async () => (await knobs())[0]).toBe(0);
        await expect.poll(async () => (await readProject(page)).macros?.[0]).toBe(0);
        const moved = await pointOn(pad, 0.6, 0.4);
        await page.mouse.move(moved.x, moved.y, { steps: 4 });
        await expect.poll(async () => (await knobs())[0]).toBe(0);
        await expect.poll(async () => (await readProject(page)).macros?.[0]).toBe(0);
        await expect.poll(async () => (await knobs())[1]).not.toBeCloseTo(0.8, 1);
        const edited = await readProject(page);
        await page.mouse.up();

        expect(edited.edits).toBe(before.edits);
        await expectRestoredAndWritable(page, edited);
        expect((await knobs())[1]).not.toBeCloseTo(0.8, 1);
    });

    test('a pad write the project refuses keeps the last written values, says so once and allows the next drag', async ({
        page,
    }) => {
        const { pad, knobs } = fermenter(page);
        const before = await readProject(page);

        await holdDrag(page, pad, 0.9, 0.8);
        await expectPair(knobs, 0.9, 0.8);
        await expectPair(async () => (await readProject(page)).macros, 0.9, 0.8);
        const written = await readProject(page);
        const writtenKnobs = await knobs();
        expect(written.edits).toBe(before.edits);
        await page.evaluate(async (entry) => {
            const { arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
            const store = arrangement.trackStore;
            const set = store.set.bind(store);
            // Only the write that carries the pad's own pair fails; any other passes through.
            store.set = (next) => {
                const device = next?.tracks
                    .flatMap((track) => [...track.devices])
                    .find((candidate) => candidate.type === 'fermenter');
                const patch = device?.deviceState?.data.patch;
                let macros: number[] = [];
                if (patch && typeof patch === 'object' && 'macros' in patch && Array.isArray(patch.macros)) {
                    macros = patch.macros.map(Number);
                }
                const [bright = -1, motion = -1] = macros;
                if (Math.abs(bright - 0.9) < 0.05 && Math.abs(motion - 0.8) < 0.05) {
                    store.set = set;
                    throw new Error('Refused project write');
                }
                set(next);
            };
        }, ENTRY);
        const near = await pointOn(pad, 0.91, 0.81);
        await page.mouse.move(near.x, near.y);

        await expect(page.getByRole('alert').filter({ hasText: 'Refused project write' })).toHaveCount(1);
        await expect(page.getByRole('button', { name: 'Notification history, 1 unread' })).toBeVisible();
        await expect.poll(knobs).toEqual(writtenKnobs);
        expect(await readProject(page)).toEqual(written);
        await page.mouse.up();

        await holdDrag(page, pad, 0.3, 0.6);
        await page.mouse.up();
        await expectPair(async () => (await readProject(page)).macros, 0.3, 0.6);
        expect((await readProject(page)).edits).toBe(before.edits);
        // Read after a later write has landed, so a second notice would have arrived by now.
        await expect(page.getByRole('button', { name: 'Notification history, 1 unread' })).toBeVisible();
    });

    for (const look of ['dark', 'light', 'forced colours'] as const) {
        test(`the dot shows on top of either label in ${look}`, async ({ page }) => {
            const { pad } = fermenter(page);
            if (look === 'forced colours') {
                await page.emulateMedia({ forcedColors: 'active' });
            }
            await page.evaluate(
                (theme) => {
                    document.documentElement.classList.remove('dark', 'light');
                    document.documentElement.classList.add(theme);
                    document.documentElement.dataset.theme = theme;
                },
                look === 'light' ? 'light' : 'dark'
            );
            const dot = pad.locator('[data-pad-puck]');

            for (const text of ['Motion', 'Bright']) {
                const label = await pad.getByText(text, { exact: true }).boundingBox();
                if (!label) {
                    throw new Error(`Expected the ${text} label to have a box`);
                }
                const middle = { x: label.x + label.width / 2, y: label.y + label.height / 2 };
                await page.mouse.click(middle.x, middle.y);
                await expect
                    .poll(async () => {
                        const box = await dot.boundingBox();
                        return box && Math.hypot(box.x + 7 - middle.x, box.y + 7 - middle.y) < 1.5;
                    })
                    .toBe(true);
                const fill = await dot.evaluate((element) => getComputedStyle(element).backgroundColor);
                expect(await colourAt(page, middle)).toEqual(fill.match(/\d+/g)?.slice(0, 3).map(Number));
            }
        });
    }

    for (const short of [
        { name: 'a 384x400 page', page: { width: 384, height: 400 } },
        { name: 'a 600x328 page', page: { width: 600, height: 328 } },
        { name: 'a 600x380 page', page: { width: 600, height: 380 } },
        { name: 'a 320x160 window', page: null },
    ]) {
        test(`in ${short.name} a finger scrolls past the pad beside it`, async ({ page }) => {
            const { dialog, pad } = fermenter(page);
            if (short.page) {
                await page.setViewportSize(short.page);
            } else {
                await dialog.getByLabel('Resize Fermenter width', { exact: true }).press('Home');
                await dialog.getByLabel('Resize Fermenter height', { exact: true }).press('Home');
            }
            const editor = dialog.getByRole('region', { name: 'Fermenter editor controls', exact: true });
            await expect.poll(() => editor.evaluate((element) => element.clientHeight)).toBeLessThan(200);
            const scrolled = () =>
                editor.evaluate((element) => {
                    let total = 0;
                    for (let at: Element | null = element; at; at = at.parentElement) {
                        total += at.scrollTop;
                    }
                    return Math.round(total);
                });
            const session = await page.context().newCDPSession(page);
            /** Puts the pad in view and returns it with the band of it a finger can reach. */
            const reach = async () => {
                await pad.evaluate((element) => element.scrollIntoView({ block: 'center' }));
                const box = await pad.boundingBox();
                const view = await editor.boundingBox();
                if (!box || !view) {
                    throw new Error('Expected the pad and the editor to have boxes');
                }
                const top = Math.max(box.y, view.y) + 4;
                const bottom = Math.min(box.y + box.height, view.y + view.height) - 4;
                return { box, view, top, bottom };
            };

            const onPad = await reach();
            expect(onPad.view.x + onPad.view.width - onPad.box.x - onPad.box.width).toBeGreaterThanOrEqual(32);
            const before = await readProject(page);
            const resting = await scrolled();
            const across = onPad.box.x + onPad.box.width / 4;
            await swipe(session, { x: across, y: onPad.bottom }, { x: across, y: onPad.top });
            await touch(session, 'touchEnd');
            await expect.poll(async () => (await readProject(page)).device).not.toBe(before.device);
            expect(await scrolled()).toBe(resting);

            const beside = await reach();
            const from = await scrolled();
            const strip = beside.box.x + beside.box.width + 16;
            await swipe(session, { x: strip, y: beside.bottom }, { x: strip, y: beside.top });
            await touch(session, 'touchEnd');
            await expect.poll(scrolled).toBeGreaterThan(from);
        });
    }

    for (const full of [
        { window: 1200, pad: 364 },
        { window: 320, pad: 304 },
    ]) {
        test(`a ${full.window}x656 window keeps the pad ${full.pad}px wide`, async ({ page }) => {
            const { dialog, pad } = fermenter(page);
            for (const [axis, to] of [
                ['width', full.window],
                ['height', 656],
            ] as const) {
                const handle = dialog.getByRole('separator', { name: `Resize Fermenter ${axis}` });
                const box = await dialog.boundingBox();
                const steps = Math.round((to - (box?.[axis] ?? to)) / 10);
                const [less, more] = axis === 'width' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
                for (let step = 0; step < Math.abs(steps); step++) {
                    await handle.press(steps < 0 ? less : more);
                }
            }

            await expect.poll(async () => (await pad.boundingBox())?.width).toBe(full.pad);
            expect((await pad.boundingBox())?.height).toBe(150);
        });
    }

    test('the strip beside the pad starts where the editor drops below 200px', async ({ page }) => {
        const { dialog, pad } = fermenter(page);
        const editor = dialog.getByRole('region', { name: 'Fermenter editor controls', exact: true });
        const editorHeight = () => editor.evaluate((element) => element.clientHeight);
        /** Changes the page's height until the editor is `target` high; the app's own rows do not all keep theirs. */
        const sizeEditor = async (target: number) => {
            await expect
                .poll(async () => {
                    const viewport = page.viewportSize();
                    const now = await editorHeight();
                    if (viewport && now !== target) {
                        await page.setViewportSize({ width: viewport.width, height: viewport.height + target - now });
                    }
                    return now;
                })
                .toBe(target);
        };
        const padWidth = async () => (await pad.boundingBox())?.width;

        await sizeEditor(199);
        await expect.poll(padWidth).toBe(332);

        await sizeEditor(200);
        await expect.poll(padWidth).toBe(364);
    });

    test('a finger dragging on the pad moves both knobs and scrolls nothing', async ({ page }) => {
        const { dialog, pad, knobs } = fermenter(page);
        await dialog.getByLabel('Resize Fermenter width', { exact: true }).press('Home');
        const height = dialog.getByLabel('Resize Fermenter height', { exact: true });
        await height.press('Home');
        for (let step = 0; step < 28; step++) {
            await height.press('ArrowDown');
        }
        const editor = dialog.getByRole('region', { name: 'Fermenter editor controls', exact: true });
        const scrolled = () => editor.evaluate((element) => Math.round(element.scrollTop));
        await pad.evaluate((element) => element.scrollIntoView({ block: 'center' }));
        const resting = await scrolled();
        expect(resting).toBeGreaterThan(0);
        const session = await page.context().newCDPSession(page);

        await swipe(session, await pointOn(pad, 0.2, 0.2), await pointOn(pad, 0.8, 0.9));
        await expectPair(knobs, 0.8, 0.9);
        await touch(session, 'touchEnd');
        await expectPair(async () => (await readProject(page)).macros, 0.8, 0.9);
        expect(await scrolled()).toBe(resting);

        // The same finger movement beside the pad does scroll, so the check above can fail.
        const box = await editor.boundingBox();
        if (!box) {
            throw new Error('Expected the editor to have a box');
        }
        await swipe(session, { x: box.x + 3, y: box.y + box.height * 0.8 }, { x: box.x + 3, y: box.y + 10 });
        await touch(session, 'touchEnd');
        await expect.poll(scrolled).toBeGreaterThan(resting);
    });
});
