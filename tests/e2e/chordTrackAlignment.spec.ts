import { type Locator, type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { add_midi_track, launch_new_project, setupWorkspace } from './e2eUtils';

// Roots and beats of the chords used here. Beats are counted from zero, four to a bar.
const C = 0;
const D_NAME = 'D';
const G = 7;
const BAR_ONE_BEAT = 0;
const BAR_THREE_BEAT = 8;
const BAR_FIVE_BEAT = 16;

type TimelineView = { pixelsPerBeat: number; scrollX: number };

async function readTimelineView(page: Page): Promise<TimelineView> {
    return page.evaluate(async () => {
        const { timelineViewStore } = await import('/src/modules/Arrangement/stores/index.ts');
        const view = timelineViewStore.value;
        if (!view) {
            throw new Error('The timeline view has no state');
        }
        return { pixelsPerBeat: view.pixelsPerBeat, scrollX: view.scrollX };
    });
}

async function addChord(page: Page, beat: number, root: number): Promise<void> {
    await page.evaluate(
        async (payload) => {
            const { executeAppAction } = await import('/src/modules/Command/useCases/index.ts');
            await executeAppAction({ type: 'addChordEvent', payload });
        },
        { beat, root, quality: 'major', duration: 4 }
    );
}

async function clearChords(page: Page): Promise<void> {
    await page.evaluate(async () => {
        const { executeAppAction } = await import('/src/modules/Command/useCases/index.ts');
        await executeAppAction({ type: 'clearChordTrack' });
    });
}

/** Opens the chord row while it holds no chord. */
async function followChords(page: Page): Promise<void> {
    await page.evaluate(async () => {
        const { executeAppAction } = await import('/src/modules/Command/useCases/index.ts');
        await executeAppAction({ type: 'toggleChordTrack', payload: { enabled: true } });
    });
}

async function zoomBy(page: Page, delta: number): Promise<void> {
    await page.evaluate(async (amount) => {
        const { zoomTimelineBy } = await import('/src/modules/Arrangement/useCases/index.ts');
        zoomTimelineBy(amount);
    }, delta);
}

async function scrollTo(page: Page, scrollX: number): Promise<void> {
    await page.evaluate(async (target) => {
        const { setTimelineHorizontalScrollbarScrollX } = await import('/src/modules/Arrangement/useCases/index.ts');
        setTimelineHorizontalScrollbarScrollX({ scrollX: target, maxScrollX: target });
    }, scrollX);
}

function chordLane(page: Page): Locator {
    return page.getByRole('region', { name: 'Chord track' });
}

function chordAt(page: Page, beat: number): Locator {
    return chordLane(page).getByRole('button', { name: new RegExp(`chord at beat ${String(beat)}$`) });
}

async function boxOf(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
    await expect(locator).toBeVisible();
    const box = await locator.boundingBox();
    if (!box) {
        throw new Error('Element has no bounds');
    }
    return box;
}

/** Where the ruler puts `beat`, in page pixels, at the zoom and scroll the app holds now. */
async function rulerXOfBeat(page: Page, beat: number): Promise<number> {
    const ruler = await boxOf(page.getByLabel('Beat ruler'));
    const { pixelsPerBeat, scrollX } = await readTimelineView(page);
    return ruler.x + beat * pixelsPerBeat - scrollX;
}

async function expectChordOnItsBeat(page: Page, beat: number): Promise<void> {
    await expect
        .poll(async () => Math.abs((await boxOf(chordAt(page, beat))).x - (await rulerXOfBeat(page, beat))), {
            message: `pixels between the chord at beat ${String(beat)} and that beat on the ruler`,
        })
        .toBeLessThanOrEqual(1);
}

/** A chip is as wide as its beats, less the pixel that parts it from the next. */
async function expectChordAsWideAsItsBeats(page: Page, beat: number, duration: number): Promise<void> {
    await expect
        .poll(
            async () => {
                const { pixelsPerBeat } = await readTimelineView(page);
                return Math.abs((await boxOf(chordAt(page, beat))).width - (duration * pixelsPerBeat - 1));
            },
            { message: `pixels between the width of the chord at beat ${String(beat)} and its beats` }
        )
        .toBeLessThanOrEqual(1);
}

test.describe('Chord track alignment with the ruler', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_midi_track(page);
    });

    test('a chord starts at its beat at two zooms and after a sideways scroll', async ({ page }) => {
        await addChord(page, BAR_ONE_BEAT, C);
        await addChord(page, BAR_FIVE_BEAT, G);

        await expectChordOnItsBeat(page, BAR_ONE_BEAT);
        await expectChordOnItsBeat(page, BAR_FIVE_BEAT);
        await expectChordAsWideAsItsBeats(page, BAR_FIVE_BEAT, 4);

        const initial = await readTimelineView(page);
        await zoomBy(page, 8);
        await expect.poll(async () => (await readTimelineView(page)).pixelsPerBeat).toBe(initial.pixelsPerBeat + 8);

        await expectChordOnItsBeat(page, BAR_ONE_BEAT);
        await expectChordOnItsBeat(page, BAR_FIVE_BEAT);
        await expectChordAsWideAsItsBeats(page, BAR_FIVE_BEAT, 4);

        // Half the later chord's distance from the start, so it stays in view.
        const scrollX = (BAR_FIVE_BEAT * (initial.pixelsPerBeat + 8)) / 2;
        await scrollTo(page, scrollX);
        await expect.poll(async () => (await readTimelineView(page)).scrollX).toBe(scrollX);

        await expectChordOnItsBeat(page, BAR_FIVE_BEAT);
    });

    test('a chord added by a right-click is drawn at the clicked bar', async ({ page }) => {
        await followChords(page);
        const lane = await boxOf(chordLane(page));
        // Half a beat into the bar: the lane places the chord on the beat the pointer is in.
        const clickX = await rulerXOfBeat(page, BAR_FIVE_BEAT + 0.5);

        await page.mouse.click(clickX, lane.y + lane.height / 2, { button: 'right' });
        await page
            .getByRole('menu', { name: 'Add chord', exact: true })
            .getByRole('menuitem', { name: `Add ${D_NAME}`, exact: true })
            .click();

        await expect(chordAt(page, BAR_FIVE_BEAT)).toHaveAccessibleName(
            `${D_NAME} chord at beat ${String(BAR_FIVE_BEAT)}`
        );
        await expectChordOnItsBeat(page, BAR_FIVE_BEAT);
    });

    test('a right-click on a drawn chord opens the menu of that chord', async ({ page }) => {
        await addChord(page, BAR_ONE_BEAT, C);
        await addChord(page, BAR_FIVE_BEAT, G);
        const drawn = await boxOf(chordAt(page, BAR_FIVE_BEAT));

        await page.mouse.click(drawn.x + drawn.width / 2, drawn.y + drawn.height / 2, { button: 'right' });

        await expect(page.getByRole('menu', { name: 'Chord actions for G', exact: true })).toBeVisible();
    });

    test('a right-click opens the chord’s menu just inside either edge and not just outside', async ({ page }) => {
        await addChord(page, BAR_FIVE_BEAT, G);
        const drawn = await boxOf(chordAt(page, BAR_FIVE_BEAT));
        const middle = drawn.y + drawn.height / 2;
        const chordMenu = page.getByRole('menu', { name: 'Chord actions for G', exact: true });
        const addMenu = page.getByRole('menu', { name: 'Add chord', exact: true });
        // The chip leaves one pixel of its beats free at the right, so outside begins past that.
        const places = [
            { x: drawn.x + 1, menu: chordMenu },
            { x: drawn.x + drawn.width - 1, menu: chordMenu },
            { x: drawn.x - 2, menu: addMenu },
            { x: drawn.x + drawn.width + 3, menu: addMenu },
        ];

        for (const { x, menu } of places) {
            await page.mouse.click(x, middle, { button: 'right' });
            await expect(menu).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(menu).toHaveCount(0);
        }
    });

    test('a chord keeps its place however the track got it and whatever is added after', async ({ page }) => {
        await addChord(page, BAR_THREE_BEAT, C);
        const first = await boxOf(chordAt(page, BAR_THREE_BEAT));

        await clearChords(page);
        await expect(chordAt(page, BAR_THREE_BEAT)).toHaveCount(0);
        await addChord(page, BAR_THREE_BEAT, C);
        const again = await boxOf(chordAt(page, BAR_THREE_BEAT));
        expect(Math.abs(again.x - first.x)).toBeLessThanOrEqual(1);

        await addChord(page, BAR_FIVE_BEAT, G);
        await expect(chordAt(page, BAR_FIVE_BEAT)).toBeVisible();
        const beside = await boxOf(chordAt(page, BAR_THREE_BEAT));
        expect(Math.abs(beside.x - first.x)).toBeLessThanOrEqual(1);

        // The place it keeps is its beat's.
        await expectChordOnItsBeat(page, BAR_THREE_BEAT);
    });
});
