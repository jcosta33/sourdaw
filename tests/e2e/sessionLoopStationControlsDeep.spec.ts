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
        // Default is 0 (auto-detect).
        await expect(fixed).toHaveValue('0');

        // Enter a positive length and commit with Enter; the commit path updates
        // the store and re-syncs the input to the committed value.
        await fixed.fill('12');
        await fixed.press('Enter');
        await expect(fixed).toHaveValue('12');
    });

    test('fixed loop length clamps a negative entry to zero on commit', async ({ page }) => {
        const fixed = page.getByRole('spinbutton', { name: /Fixed loop length/i });
        await expect(fixed).toHaveValue('0');

        // commitFixedLoopLength runs Math.max(0, parsed); only the commit
        // round-trip can turn "-7" into "0" (a bare echo would leave "-7").
        await fixed.fill('-7');
        await fixed.press('Enter');
        await expect(fixed).toHaveValue('0');
    });

    test('stop all transitions a playing slot to stopped', async ({ page }) => {
        const region = page.getByRole('region', { name: 'Loop station' });

        // Create one slot in the first track's row 1.
        await region.getByRole('button', { name: `Create loop slot row 1 on ${LOOP_TRACK_NAME}` }).click();

        // empty -> recording.
        const record = region.getByRole('button', { name: `Record or overdub slot 1 on ${LOOP_TRACK_NAME}` });
        await record.click();
        await expect(region.getByText('Rec', { exact: true })).toBeVisible();
        await waitForLoopStationInputFrames(page);

        // recording -> playing (records the first layer).
        await region.getByRole('button', { name: `Finish slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
        await expect(region.getByText('Play', { exact: true })).toBeVisible();

        // stopAllSlots maps playing -> stopped; observe the slot state label.
        await page.getByRole('button', { name: 'Stop all loops' }).click();
        await expect(region.getByText('Stop', { exact: true })).toBeVisible();
        await expect(region.getByText('Play', { exact: true })).toHaveCount(0);
    });
});
