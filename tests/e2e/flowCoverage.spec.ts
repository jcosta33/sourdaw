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
});

// ---------------------------------------------------------------------------
// Arrangement sections — right-click → Add Section grows the section list.
// ---------------------------------------------------------------------------

test.describe('Arrangement sections', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_track(page, 'MIDI');
    });

    test('Right-click → Add Section creates a section', async ({ page }) => {
        const sections = page.getByRole('region', { name: 'Arrangement sections' });
        await expect(sections.getByText('Right-click to add arrangement sections')).toBeVisible();

        const box = await sections.boundingBox();
        if (!box) {
            throw new Error('sections region missing');
        }
        await sections.click({ button: 'right', position: { x: 50, y: box.height * 0.5 } });

        // The context menu is a floating surface (not role=menu); click by text.
        await page.getByText('Add Section', { exact: true }).click();
        await page.waitForTimeout(500);

        // The empty hint is gone; a named section appears.
        await expect(sections.getByText('Right-click to add arrangement sections')).toHaveCount(0);
        await expect(sections.getByText(/New Section/i)).toBeVisible();
    });

    async function createSection(page: import('@playwright/test').Page): Promise<void> {
        const sections = page.getByRole('region', { name: 'Arrangement sections' });
        const box = await sections.boundingBox();
        if (!box) {
            throw new Error('sections region missing');
        }
        await sections.click({ button: 'right', position: { x: 50, y: box.height * 0.5 } });
        await page.getByRole('menu').getByRole('button', { name: 'Add Section', exact: true }).click();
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
