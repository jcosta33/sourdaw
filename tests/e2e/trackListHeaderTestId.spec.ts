import { test, expect } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';
import {
    addTracks,
    expectHandleClearOfControls,
    expectRowsFillColumn,
    failMasterFreeze,
    HANDLE_CHECK_WIDTHS,
    scrollbarGutter,
    setColumnWidth,
    setTrackListScrollbar,
} from './helpers/trackListColumn';

async function addFirstTrack(page: import('@playwright/test').Page): Promise<void> {
    const emptyStateMidiButton = page.locator('button').filter({ hasText: 'MIDI' }).filter({ hasText: 'Keys' });
    await emptyStateMidiButton.waitFor({ state: 'visible' });
    await emptyStateMidiButton.click();
    const trackList = page.getByRole('grid', { name: /Track list/i }).first();
    await trackList.getByRole('row').filter({ hasText: /MIDI/i }).first().waitFor({ state: 'visible' });
}

test.describe('Track list header — test-id targeted', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await addFirstTrack(page);
    });

    const openTrackOptions = async (page: import('@playwright/test').Page): Promise<void> => {
        await page.getByRole('button', { name: 'Track options', exact: true }).click();
    };

    test('track height cycle item is present via test ID', async ({ page }) => {
        await openTrackOptions(page);
        const height = page.getByTestId('track-height-cycle');
        await expect(height).toBeVisible({ timeout: 10_000 });
        // The item names the current height.
        await expect(height).toContainText('Track height');
    });

    test('clicking track height cycle changes the label', async ({ page }) => {
        await openTrackOptions(page);
        const height = page.getByTestId('track-height-cycle');
        await expect(height).toBeVisible({ timeout: 10_000 });

        const before = (await height.textContent()) ?? '';
        await height.click();
        await openTrackOptions(page);
        await expect(height).toContainText('Track height');
        await expect(height).not.toHaveText(before);
    });

    test('add folder item is present via test ID', async ({ page }) => {
        await openTrackOptions(page);
        const folder = page.getByTestId('add-folder-button');
        await expect(folder).toBeVisible({ timeout: 10_000 });
    });

    test('clicking add folder creates a folder track', async ({ page }) => {
        const trackList = page.getByRole('grid', { name: /Track list/i }).first();
        const initialRows = await trackList.getByRole('row').count();

        await openTrackOptions(page);
        const folder = page.getByTestId('add-folder-button');
        await folder.click();
        await expect(trackList.getByRole('button', { name: 'Collapse folder Folder 1' })).toBeVisible();

        await expect(trackList.getByRole('row')).toHaveCount(initialRows + 1);
    });

    test('add track button is present alongside the height and folder items', async ({ page }) => {
        await expect(page.getByTestId('add-track-button')).toBeVisible({ timeout: 10_000 });
        await openTrackOptions(page);
        await expect(page.getByTestId('track-height-cycle')).toBeVisible({ timeout: 10_000 });
        await expect(page.getByTestId('add-folder-button')).toBeVisible({ timeout: 10_000 });
    });
});

test.describe('the track column without a scrollbar gutter', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await addTracks(page, 20);
        await setTrackListScrollbar(page, 'hidden');
    });

    for (const width of HANDLE_CHECK_WIDTHS) {
        test(`leaves every control of the list clear of the resize handle at ${width}px`, async ({ page }) => {
            await failMasterFreeze(page);
            await setColumnWidth(page, width);
            expect(await scrollbarGutter(page)).toBe(0);
            await expectRowsFillColumn(page);

            await expectHandleClearOfControls(page);
        });
    }
});
