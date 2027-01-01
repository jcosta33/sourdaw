import { expect, test } from './e2eTest';
import { launch_new_project, open_playback_options, setupWorkspace } from './e2eUtils';

/**
 * Playback options offering a volume slider is covered elsewhere, but those
 * specs only assert the slider exists (`aria-valuenow` not null) — a
 * pure-existence check that passes for any value. This spec covers the real
 * gap: the slider's value actually changes on keyboard input.
 *
 * The slider is a Radix UI thumb (`<span role="slider">`), not a native range
 * input, so `inputValue()` does not apply. The thumb keeps a stable accessible
 * name (`aria-label="Metronome volume"`), a numeric `aria-valuenow` (`0..100`),
 * and a formatted `aria-valuetext` (`N%`), with step `1` mapped to `0.01`
 * normalized `metronomeVolume`, so asserting `aria-valuenow` and
 * `aria-valuetext` change is a faithful, non-bogus state-change assertion.
 */
test.describe('Transport metronome volume slider', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Metronome volume slider value increases on ArrowUp', async ({ page }) => {
        const metronome = page.getByRole('button', { name: 'Metronome', exact: true });
        await expect(metronome).toHaveAttribute('aria-pressed', 'false');

        await metronome.click();
        await expect(metronome).toHaveAttribute('aria-pressed', 'true');

        await open_playback_options(page);
        const slider = page.getByRole('slider', { name: 'Metronome volume', exact: true });
        await expect(slider).toBeVisible();

        // Default metronomeVolume is 0.5 (TransportState default); step is 1 percentage point (0.01 normalized).
        await expect(slider).toHaveAttribute('aria-label', 'Metronome volume');
        await expect(slider).toHaveAttribute('aria-valuemin', '0');
        await expect(slider).toHaveAttribute('aria-valuemax', '100');
        await expect(slider).toHaveAttribute('aria-valuenow', '50');
        await expect(slider).toHaveAttribute('aria-valuetext', '50%');

        await slider.press('ArrowUp');

        // One ArrowUp increments the controlled percentage by one step (50 -> 51, stored as 0.51),
        // which round-trips through setMetronomeVolume and updates aria-valuenow and aria-valuetext.
        await expect(slider).toHaveAttribute('aria-label', 'Metronome volume');
        await expect(slider).toHaveAttribute('aria-valuenow', '51');
        await expect(slider).toHaveAttribute('aria-valuetext', '51%');

        // A second step proves this is a real accumulating state change, not a
        // one-shot toggle.
        await slider.press('ArrowUp');
        await expect(slider).toHaveAttribute('aria-label', 'Metronome volume');
        await expect(slider).toHaveAttribute('aria-valuenow', '52');
        await expect(slider).toHaveAttribute('aria-valuetext', '52%');
    });
});
