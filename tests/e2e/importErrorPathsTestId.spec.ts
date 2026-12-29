import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

// A corrupt MIDI import notifies with an error through the alert region naming
// the file and the corrupt-MIDI reason; the track count must not rise.
test.describe('Import error paths — corrupt MIDI rejected', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('a corrupt .mid surfaces an error toast and adds no track', async ({ page }) => {
        const trackList = page.getByRole('grid', { name: /Track list/i }).first();

        await page.keyboard.press(`${MOD}+K`);
        const palette = page.getByTestId('command-palette-input');
        await palette.fill('Add Audio Track');
        const trackRows = trackList.getByRole('row');
        const tracksBeforeAdd = await trackRows.count();
        await page.getByRole('option', { name: /^Add Audio Track/ }).click();
        await expect(trackRows).toHaveCount(tracksBeforeAdd + 1);
        const tracksAfterAdd = await trackList.getByRole('row').count();
        expect(tracksAfterAdd).toBeGreaterThanOrEqual(1);

        await trackList.getByRole('row').first().click({ button: 'right' });
        await page.getByRole('menu').waitFor({ state: 'visible' });
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('menuitem', { name: /Import MIDI/i }).click();
        const fileChooser = await chooser;
        await fileChooser.setFiles({
            name: 'corrupt.mid',
            mimeType: 'audio/midi',
            buffer: Buffer.from('this is not a midi file'.repeat(8)),
        });

        const toast = page.getByTestId('notification-toast');
        await expect(toast).toBeVisible({ timeout: 10_000 });
        await expect(toast).toContainText(/corrupt\.mid/i);
        await expect(toast).toContainText(/invalid or corrupt MIDI file/i);

        await expect(page.getByRole('alert').filter({ hasText: /Failed to import "corrupt\.mid"/ })).toHaveText(
            'Failed to import "corrupt.mid" - invalid or corrupt MIDI file'
        );

        await expect(trackList.getByRole('row')).toHaveCount(tracksAfterAdd);
        await toast.getByRole('button', { name: 'Dismiss notification' }).click();
        await expect(toast).toHaveCount(0);
    });
});
