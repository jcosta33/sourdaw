import { test, expect } from './e2eTest';
import {
    LOOP_TRACK_NAME,
    openLoopStationWithStereoInput,
    waitForLoopStationInputFrames,
} from './loopStationAudioFixture';

test.describe('Loop station controls — fixed length & stop all (state depth)', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await openLoopStationWithStereoInput(page);
    });

    test('fixed loop length input commits and persists a new value', async ({ page }) => {
        const fixed = page.getByRole('spinbutton', { name: /Fixed loop length/i });
        await expect(fixed).toBeVisible();
        // Default is 0 (auto-detect), which the field words instead of showing.
        await expect(fixed).toHaveValue('');
        await expect(fixed).toHaveAttribute('placeholder', 'Auto');

        // Enter a positive length and commit with Enter; the commit path updates
        // the store and re-syncs the input to the committed value.
        await fixed.fill('12');
        await fixed.press('Enter');
        await expect(fixed).toHaveValue('12');
    });

    test('fixed loop length clamps a negative entry to zero on commit', async ({ page }) => {
        const fixed = page.getByRole('spinbutton', { name: /Fixed loop length/i });
        await fixed.fill('12');
        await fixed.press('Enter');
        await expect(fixed).toHaveValue('12');

        // Only the commit round-trip can clamp "-7" to the stored 0, which empties
        // the field (a bare echo would leave "-7", an ignored entry "12").
        await fixed.fill('-7');
        await fixed.press('Enter');
        await expect(fixed).toHaveValue('');
    });

    test('stop all transitions a playing slot to stopped', async ({ page }) => {
        const region = page.getByRole('region', { name: 'Loop station' });

        // Create one slot in the first track's row 1.
        await region.getByRole('button', { name: `Create loop slot row 1 on ${LOOP_TRACK_NAME}` }).click();

        // empty -> recording.
        const record = region.getByRole('button', { name: `Record or overdub slot 1 on ${LOOP_TRACK_NAME}` });
        await record.click();
        await expect(region.getByText('Recording', { exact: true })).toBeVisible();
        await waitForLoopStationInputFrames(page);

        // recording -> playing (records the first layer).
        await region.getByRole('button', { name: `Finish slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
        await expect(region.getByText('Playing', { exact: true })).toBeVisible();

        // stopAllSlots maps playing -> stopped; observe the slot state label.
        await page.getByRole('button', { name: 'Stop all loops' }).click();
        await expect(region.getByText('Stopped', { exact: true })).toBeVisible();
        await expect(region.getByText('Playing', { exact: true })).toHaveCount(0);
    });
});
