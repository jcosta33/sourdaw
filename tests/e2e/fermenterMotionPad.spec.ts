import { env } from 'node:process';

import { type CDPSession, type Locator, type Page } from '@playwright/test';

import { isBuiltE2eShardRun } from '../../scripts/e2eServerIdentity';

import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

const UNDO = process.platform === 'darwin' ? 'Meta+z' : 'Control+z';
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
        const saved: { macros?: number[] } | undefined = JSON.parse(JSON.stringify(device)).deviceState?.data?.patch;
        return {
            device: JSON.stringify(device),
            macros: saved?.macros?.slice(0, 2) ?? null,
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

async function expectPair(read: () => Promise<number[] | null>, x: number, y: number): Promise<void> {
    await expect.poll(async () => (await read())?.[0]).toBeCloseTo(x, 1);
    await expect.poll(async () => (await read())?.[1]).toBeCloseTo(y, 1);
}

/**
 * A release that writes nothing gives no signal of its own. The next drag's write does: history
 * holding that one entry, and one undo landing on `resting`, show that nothing landed before it.
 */
async function expectNothingWritten(page: Page, resting: Awaited<ReturnType<typeof readProject>>): Promise<void> {
    const { pad } = fermenter(page);
    await holdDrag(page, pad, 0.3, 0.6);
    await page.mouse.up();
    await expect.poll(async () => (await readProject(page)).edits).toBe(resting.edits + 1);
    await page.keyboard.press(UNDO);
    await expect.poll(() => readProject(page)).toEqual(resting);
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

    test('one drag writes both macros to the project and one undo key press returns both', async ({ page }) => {
        const { pad, knobs } = fermenter(page);
        const before = await readProject(page);
        const knobsBefore = await knobs();

        await holdDrag(page, pad, 0.9, 0.8);
        await expectPair(knobs, 0.9, 0.8);
        expect(await readProject(page)).toEqual(before);
        await page.mouse.up();

        await expectPair(async () => (await readProject(page)).macros, 0.9, 0.8);
        expect((await readProject(page)).edits).toBe(before.edits + 1);
        await expectPair(knobs, 0.9, 0.8);

        await page.keyboard.press(UNDO);
        await expect.poll(async () => (await readProject(page)).device).toBe(before.device);
        await expect.poll(knobs).toEqual(knobsBefore);
        expect((await readProject(page)).edits).toBe(before.edits);
    });

    test('a second drag is its own edit, undone on its own', async ({ page }) => {
        const { pad, knobs } = fermenter(page);
        const before = await readProject(page);

        await holdDrag(page, pad, 0.9, 0.8);
        await page.mouse.up();
        await expect.poll(async () => (await readProject(page)).edits).toBe(before.edits + 1);
        const first = await readProject(page);

        await holdDrag(page, pad, 0.3, 0.6);
        await expectPair(knobs, 0.3, 0.6);
        await page.mouse.up();
        await expectPair(async () => (await readProject(page)).macros, 0.3, 0.6);
        expect((await readProject(page)).edits).toBe(before.edits + 2);

        await page.keyboard.press(UNDO);
        await expect.poll(async () => (await readProject(page)).device).toBe(first.device);
        await expectPair(knobs, 0.9, 0.8);
        await page.keyboard.press(UNDO);
        await expect.poll(async () => (await readProject(page)).device).toBe(before.device);
    });

    test('losing the pointer capture cancels the drag and writes nothing', async ({ page }) => {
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
        await expectNothingWritten(page, before);
    });

    test('a click beside the centre of the dot changes nothing', async ({ page }) => {
        const { pad, knobs } = fermenter(page);
        const untouched = await readProject(page);

        // A press elsewhere does move the dot, so the click below has something to leave alone.
        const elsewhere = await pointOn(pad, 0.8, 0.3);
        await page.mouse.click(elsewhere.x, elsewhere.y);
        await expectPair(async () => (await readProject(page)).macros, 0.8, 0.3);
        await expect.poll(async () => (await readProject(page)).edits).toBe(untouched.edits + 1);
        const before = await readProject(page);
        const knobsBefore = await knobs();
        const dot = await pad.locator('[data-pad-puck]').boundingBox();
        if (!dot) {
            throw new Error('Expected the pad dot to have a box');
        }

        await page.mouse.click(dot.x + dot.width / 2 + 4, dot.y + dot.height / 2);

        await expectNothingWritten(page, before);
        await expect.poll(knobs).toEqual(knobsBefore);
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
        await expectNothingWritten(page, before);
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
    });

    test('a cancelled touch writes nothing', async ({ page }) => {
        const { pad, knobs } = fermenter(page);
        const before = await readProject(page);
        const knobsBefore = await knobs();
        const session = await page.context().newCDPSession(page);

        await swipe(session, await pointOn(pad, 0.2, 0.2), await pointOn(pad, 0.9, 0.8));
        await expectPair(knobs, 0.9, 0.8);
        await touch(session, 'touchCancel');

        await expect.poll(knobs).toEqual(knobsBefore);
        await expectNothingWritten(page, before);
    });

    test('an edit from the keyboard during a drag wins over the release', async ({ page }) => {
        const { pad, brightness, knobs } = fermenter(page);
        const before = await readProject(page);

        await holdDrag(page, pad, 0.9, 0.8);
        await expectPair(knobs, 0.9, 0.8);
        // Pressing on the pad takes focus, so the knob is focused while the drag is held.
        await brightness.focus();
        await page.keyboard.press('Home');
        await expect.poll(async () => (await knobs())[0]).toBe(0);
        await expect.poll(async () => (await readProject(page)).macros?.[0]).toBe(0);
        const edited = await readProject(page);
        await page.mouse.up();

        // A knob edit adds nothing to history, so an entry here would be the pad's.
        expect(edited.edits).toBe(before.edits);
        await expectNothingWritten(page, edited);
        expect((await knobs())[1]).not.toBeCloseTo(0.8, 1);
    });

    test('a release the project refuses keeps the old values, says so once and allows the next drag', async ({
        page,
    }) => {
        const { pad, knobs } = fermenter(page);
        const before = await readProject(page);
        const knobsBefore = await knobs();

        await holdDrag(page, pad, 0.9, 0.8);
        await expectPair(knobs, 0.9, 0.8);
        await page.evaluate(async (entry) => {
            const { arrangement }: typeof import('./persistedHydrationEntry') = await import(entry);
            const store = arrangement.trackStore;
            const set = store.set.bind(store);
            // Only the write that carries the pad's own pair fails; any other passes through.
            store.set = (next) => {
                const device = next?.tracks
                    .flatMap((track) => [...track.devices])
                    .find((candidate) => candidate.type === 'fermenter');
                const saved: { macros?: number[] } | undefined =
                    device && JSON.parse(JSON.stringify(device)).deviceState?.data?.patch;
                const [bright = -1, motion = -1] = saved?.macros ?? [];
                if (Math.abs(bright - 0.9) < 0.05 && Math.abs(motion - 0.8) < 0.05) {
                    store.set = set;
                    throw new Error('Refused project write');
                }
                set(next);
            };
        }, ENTRY);
        await page.mouse.up();

        await expect(page.getByRole('alert').filter({ hasText: 'Refused project write' })).toHaveCount(1);
        await expect(page.getByRole('button', { name: 'Notification history, 1 unread' })).toBeVisible();
        await expect.poll(knobs).toEqual(knobsBefore);
        expect(await readProject(page)).toEqual(before);

        await holdDrag(page, pad, 0.3, 0.6);
        await page.mouse.up();
        await expectPair(async () => (await readProject(page)).macros, 0.3, 0.6);
        expect((await readProject(page)).edits).toBe(before.edits + 1);
        // Read after a later write has landed, so a second notice would have arrived by now.
        await expect(page.getByRole('button', { name: 'Notification history, 1 unread' })).toBeVisible();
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
