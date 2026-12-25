import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace, wait_for_workspace_ready } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function add_track(page: import('@playwright/test').Page, kind: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    await page.getByPlaceholder('Type a command...', { exact: true }).fill(`Add ${kind} Track`);
    await page.getByRole('option', { name: `Add ${kind} Track` }).click();
}

// ---------------------------------------------------------------------------
// Transport — loop toggle round-trips via aria-pressed.
// ---------------------------------------------------------------------------

test.describe('Transport recording flow', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Loop toggle round-trips aria-pressed true → false', async ({ page }) => {
        const loop = page.getByRole('button', { name: 'Loop', exact: true });
        await expect(loop).toHaveAttribute('aria-pressed', 'false');

        await loop.click();
        await expect(loop).toHaveAttribute('aria-pressed', 'true');

        await loop.click();
        await expect(loop).toHaveAttribute('aria-pressed', 'false');
    });

    test('Play then Stop leaves the transport stable', async ({ page }) => {
        const play = page.getByRole('button', { name: 'Play' }).or(page.getByRole('button', { name: 'Pause' }));
        const stop = page.getByRole('button', { name: 'Stop' });

        await play.first().click();
        await page.waitForTimeout(400);
        await stop.click();
        await page.waitForTimeout(400);

        await expect(page.getByRole('toolbar', { name: 'Transport controls' })).toBeVisible();
        // After stop, the Play button is available again (not stuck on Pause).
        await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
    });
});

// ---------------------------------------------------------------------------
// Chord track (Pop Song) — follow toggle flips aria-checked.
// ---------------------------------------------------------------------------

test.describe('Chord track with template', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(60000);
        await setupWorkspace(page);
        await page.getByLabel('Sourdaw — start a project').waitFor({ state: 'visible' });
        await page.locator('#launch-from-template').click();
        await page.getByRole('button', { name: 'Pop Song' }).click();
        await wait_for_workspace_ready(page);
    });

    test('Harmonic-follow toggle flips aria-checked', async ({ page }) => {
        const chord_track = page.getByRole('region', { name: 'Chord track' });
        await expect(chord_track).toBeVisible();

        const options = page.getByRole('button', { name: 'Chord track options' });
        const follow = page.getByRole('menuitemcheckbox', { name: /harmonic following/i });
        await chord_track.hover();
        await options.click();
        const before = await follow.getAttribute('aria-checked');
        await follow.click();
        await chord_track.hover();
        await options.click();
        await expect(follow).not.toHaveAttribute('aria-checked', before ?? '');
    });

    test('A click on a section, flag or chord leaves Space and Delete where they were', async ({ page }) => {
        // Pop Song ships sections but no markers, so the flag under test is added from the ruler.
        await page.getByLabel('Beat ruler').click({ button: 'right', position: { x: 4 * 12 + 2, y: 15 } });
        await page.getByRole('button', { name: 'Add Marker at Beat 4' }).click();
        await expect(page.getByRole('button', { name: /^New Marker, bar 2, beat 1/ })).toBeVisible();

        const items = [
            page.getByRole('region', { name: 'Arrangement sections' }).getByRole('button').first(),
            page.getByRole('group', { name: 'Timeline markers' }).getByRole('button').first(),
            page.locator('[data-chord-event-id]').first(),
        ];
        const stop = page.getByTestId('transport-stop');
        const readProject = () =>
            page.evaluate(async () => {
                const {
                    trackStore,
                    markerStore,
                    clipSelectionStore,
                }: typeof import('../../src/modules/Arrangement/stores') =
                    await import('/src/modules/Arrangement/stores/index.ts');
                const { undoStore }: typeof import('../../src/modules/Command/stores') =
                    await import('/src/modules/Command/stores/index.ts');
                const { chordTrackStore }: typeof import('../../src/modules/MIDI/stores') =
                    await import('/src/modules/MIDI/stores/index.ts');
                const { transportStore }: typeof import('../../src/modules/Transport/stores') =
                    await import('/src/modules/Transport/stores/index.ts');
                return {
                    tracks: trackStore.value?.tracks.length,
                    selectedClips: clipSelectionStore.value?.selectedClipIds.length,
                    undoSteps: undoStore.value?.past.length ?? 0,
                    clips: trackStore.value?.tracks.flatMap((track) => track.clips).length,
                    sections: markerStore.value?.sections.length,
                    markers: markerStore.value?.markers.length,
                    chords: chordTrackStore.value?.events.length,
                    isPlaying: transportStore.value?.isPlaying,
                };
            });
        // Pop Song ships no clips, so give Delete one to remove: on the Kick row, well past the flag.
        const kickRow = page
            .getByRole('grid', { name: /Track list/i })
            .first()
            .locator('[data-track-id]')
            .filter({ has: page.getByText('Kick', { exact: true }) });
        const timeline = page.getByLabel('Timeline editor surface');
        const rowBox = await kickRow.boundingBox();
        const timelineBox = await timeline.boundingBox();
        if (!rowBox || !timelineBox) {
            throw new Error('the Kick row and the timeline must both be laid out');
        }
        const laneY = rowBox.y - timelineBox.y + rowBox.height / 2;
        await timeline.click({ button: 'right', position: { x: 25 * 12 + 2, y: laneY } });
        await page.getByRole('menuitem', { name: 'Add Clip Here' }).click();
        await expect.poll(async () => (await readProject()).clips).toBeGreaterThan(0);
        // A click on the empty lane puts the keyboard back on the timeline, with the playhead near the start.
        await timeline.click({ position: { x: 2 * 12, y: laneY } });

        const before = await readProject();
        expect(before.clips).toBeGreaterThan(0);
        expect(before.selectedClips).toBe(0);

        for (const item of items) {
            await item.click();
            await expect(item).not.toBeFocused();
            // With nothing selected, Delete has nothing to take. Space, pressed after it, shows the keys were read.
            await page.keyboard.press('Delete');
            await page.keyboard.press('Space');
            await expect.poll(async () => (await readProject()).isPlaying).toBe(true);
            expect(await readProject()).toEqual({ ...before, isPlaying: true });
            await stop.click();

            await page.keyboard.press(`${MOD}+a`);
            await item.click();
            await page.keyboard.press('Delete');
            await expect.poll(readProject).toMatchObject({
                ...before,
                clips: 0,
                undoSteps: before.undoSteps + 1,
                isPlaying: false,
            });
            await page.keyboard.press(`${MOD}+z`);
            await expect.poll(async () => (await readProject()).clips).toBe(before.clips);
            await expect.poll(readProject).toEqual(before);
        }
    });
});

// ---------------------------------------------------------------------------
// Arrangement sections — the first is added from the ruler's menu, which brings
// the section bar; the bar then carries its own menus and keys.
// ---------------------------------------------------------------------------

test.describe('Arrangement sections', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');
    });

    test('The ruler menu adds the first section, which brings the section bar', async ({ page }) => {
        await expect(page.getByRole('region', { name: 'Arrangement sections' })).toHaveCount(0);

        await createSection(page);
    });

    test('Sections are walked, renamed, moved and deleted from the keyboard', async ({ page }) => {
        await createSection(page);
        const sections = page.getByRole('region', { name: 'Arrangement sections' });
        // Past the end of the first section, which the ruler's menu placed near the start.
        await sections.click({ button: 'right', position: { x: 400, y: 10 } });
        await page.getByRole('menu').getByRole('button', { name: 'Add Section', exact: true }).click();
        const buttons = sections.getByRole('button');
        await expect(buttons).toHaveCount(2);

        // The bar follows the track list's resize handle in the tab order.
        await page.getByRole('separator', { name: 'Resize track list' }).focus();
        await page.keyboard.press('Tab');
        await expect(buttons.nth(0)).toBeFocused();
        await page.keyboard.press('ArrowRight');
        await expect(buttons.nth(1)).toBeFocused();

        await page.keyboard.press('Enter');
        await page.getByRole('textbox', { name: 'Section name' }).fill('Bridge');
        await page.keyboard.press('Enter');
        const bridge = sections.getByRole('button', { name: /^Bridge, bar/ });
        await expect(bridge).toBeFocused();
        const placed = await bridge.getAttribute('aria-label');

        await page.keyboard.press('Alt+ArrowRight');
        await expect(bridge).not.toHaveAccessibleName(placed ?? '');
        await page.keyboard.press(`${MOD}+z`);
        await expect(bridge).toHaveAccessibleName(placed ?? '');

        await page.keyboard.press('Delete');
        await expect(buttons).toHaveCount(1);
        await expect(buttons.nth(0)).toBeFocused();
        await page.keyboard.press(`${MOD}+z`);
        await expect(buttons).toHaveCount(2);
    });

    async function createSection(page: import('@playwright/test').Page): Promise<void> {
        const sections = page.getByRole('region', { name: 'Arrangement sections' });
        await page.getByLabel('Beat ruler').click({ button: 'right', position: { x: 50, y: 10 } });
        await page
            .getByRole('menu')
            .getByRole('button', { name: /^Add Section at Beat \d+$/ })
            .click();
        await expect(sections.getByText('New Section', { exact: true })).toBeVisible();
    }

    async function openSectionMenu(page: import('@playwright/test').Page): Promise<void> {
        const sections = page.getByRole('region', { name: 'Arrangement sections' });
        await sections.click({ button: 'right', position: { x: 60, y: 10 } });
        await expect(page.getByRole('menu')).toBeVisible();
    }

    async function readSectionTransport(page: import('@playwright/test').Page) {
        return page.evaluate(async () => {
            const { transportStore }: typeof import('../../src/modules/Transport/stores') =
                await import('/src/modules/Transport/stores/index.ts');
            const state = transportStore.value;
            if (!state) {
                throw new Error('transport state missing');
            }
            return {
                playheadPosition: state.playheadPosition,
                loopStart: state.loopStart,
                loopEnd: state.loopEnd,
                isLooping: state.isLooping,
                isPlaying: state.isPlaying,
            };
        });
    }

    test('Loop Section starts playback over its exact section range', async ({ page }) => {
        await createSection(page);
        await openSectionMenu(page);
        await page.getByRole('menu').getByRole('button', { name: 'Loop Section', exact: true }).click();

        await expect
            .poll(() => readSectionTransport(page))
            .toMatchObject({
                loopStart: 4,
                loopEnd: 20,
                isLooping: true,
                isPlaying: true,
            });
        await expect(page.getByRole('button', { name: 'Loop', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await page.getByTestId('transport-stop').click();
    });

    test('Play Section starts at the section and disables an active loop', async ({ page }) => {
        await createSection(page);
        const loopButton = page.getByRole('button', { name: 'Loop', exact: true });
        await loopButton.click();
        await expect(loopButton).toHaveAttribute('aria-pressed', 'true');
        await openSectionMenu(page);
        await page.getByRole('menu').getByRole('button', { name: 'Play Section', exact: true }).click();

        await expect
            .poll(() => readSectionTransport(page))
            .toMatchObject({
                playheadPosition: 4,
                loopStart: 4,
                loopEnd: 20,
                isLooping: false,
                isPlaying: true,
            });
        await expect(page.getByRole('button', { name: 'Loop', exact: true })).toHaveAttribute('aria-pressed', 'false');
        await page.getByTestId('transport-stop').click();
    });
});

// ---------------------------------------------------------------------------
// Adjustment layer — persists in the strip after creation.
// ---------------------------------------------------------------------------

test.describe('Adjustment layer interactions', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');
    });

    test('Creating a volume adjustment layer adds a named row', async ({ page }) => {
        // The strip appears with the first layer, which the track list's add menu creates.
        const strip = page.getByRole('region', { name: 'Adjustment layers' });
        await page.getByRole('button', { name: 'Add track' }).click();
        await page.getByRole('menuitem', { name: 'Add adjustment layer' }).click();
        await page.getByRole('menuitem', { name: 'Volume', exact: true }).click();

        await expect(strip.getByText(/Volume Layer/i)).toBeVisible();
    });
});

// ---------------------------------------------------------------------------
// Panel layout — toggles round-trip the panel visibility.
// ---------------------------------------------------------------------------

test.describe('Panel layout persistence', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Browser toggle hides then restores the panel', async ({ page }) => {
        const toggle = page.getByRole('button', { name: 'Toggle browser' });
        const browser = page.getByRole('complementary', { name: 'Browser panel' });
        await expect(browser).toBeVisible();

        await toggle.click();
        await expect(browser).toHaveCount(0);

        await toggle.click();
        await expect(browser).toBeVisible();
    });

    test('Inspector toggle hides then restores the panel', async ({ page }) => {
        const toggle = page.getByRole('button', { name: 'Toggle inspector' });
        const inspector = page.getByRole('complementary', { name: 'Inspector panel' });
        await expect(inspector).toBeVisible();

        await toggle.click();
        await expect(inspector).toHaveCount(0);

        await toggle.click();
        await expect(inspector).toBeVisible();
    });

    test('Bottom dock opens and closes via its toggle and close button', async ({ page }) => {
        const dock_toggle = page.getByRole('button', { name: 'Toggle bottom dock' });
        const panel = page.locator('#bottom-dock-tabpanel');

        await dock_toggle.click();
        await expect(panel).toBeVisible();
        await page.getByRole('button', { name: 'Close bottom dock' }).click();
        await expect(panel).toHaveCount(0);
    });
});
