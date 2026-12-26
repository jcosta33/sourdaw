import { expect, test } from './e2eTest';
import { launch_new_project, open_playback_options, setupWorkspace } from './e2eUtils';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

test.describe('Transport Advanced Controls', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('Can toggle the metronome and reveal its volume slider', async ({ page }) => {
        const metronome = page.getByRole('button', { name: 'Metronome', exact: true });
        await expect(metronome).toHaveAttribute('aria-pressed', 'false');

        await metronome.click();
        await expect(metronome).toHaveAttribute('aria-pressed', 'true');

        const options = await open_playback_options(page);
        await expect(page.getByRole('slider', { name: /Metronome volume/ })).toBeVisible();
        await options.close();

        await metronome.click();
        await expect(metronome).toHaveAttribute('aria-pressed', 'false');
    });

    test('Can toggle loop mode', async ({ page }) => {
        const loop = page.getByRole('button', { name: 'Loop', exact: true });
        await expect(loop).toHaveAttribute('aria-pressed', 'false');

        await loop.click();
        await expect(loop).toHaveAttribute('aria-pressed', 'true');

        await loop.click();
        await expect(loop).toHaveAttribute('aria-pressed', 'false');
    });

    test('Can toggle punch in/out', async ({ page }) => {
        const punch = page.getByRole('button', { name: 'Punch in/out' });
        await expect(punch).toHaveAttribute('aria-pressed', 'false');

        await punch.click();
        await expect(punch).toHaveAttribute('aria-pressed', 'true');

        await punch.click();
        await expect(punch).toHaveAttribute('aria-pressed', 'false');
    });

    test('Can toggle count-in and choose each bar value', async ({ page }) => {
        const count_in = page.getByRole('button', { name: 'Count-in', exact: true });
        await expect(count_in).toHaveAttribute('aria-pressed', 'false');

        await count_in.click();
        await expect(count_in).toHaveAttribute('aria-pressed', 'true');

        await open_playback_options(page);
        const bars = page.getByRole('radiogroup', { name: 'Count-in bars' });
        await expect(bars.getByRole('radio', { name: '1 bar' })).toBeChecked();

        for (const name of ['2', '4', '1 bar']) {
            await bars.getByRole('radio', { name }).click();
            await expect(bars.getByRole('radio', { name })).toBeChecked();
        }
    });

    test('Can toggle auto-scroll (default on)', async ({ page }) => {
        const auto_scroll = page.getByRole('button', { name: 'Follow playhead' });
        await expect(auto_scroll).toHaveAttribute('aria-pressed', 'true');

        await auto_scroll.click();
        await expect(auto_scroll).toHaveAttribute('aria-pressed', 'false');

        await auto_scroll.click();
        await expect(auto_scroll).toHaveAttribute('aria-pressed', 'true');
    });

    test('Can switch solo mode between SIP and PFL', async ({ page }) => {
        await open_playback_options(page);
        const solo_group = page.getByRole('radiogroup', { name: 'Solo mode' });

        await expect(solo_group.getByRole('radio', { name: 'SIP' })).toBeChecked();

        await solo_group.getByRole('radio', { name: 'PFL' }).click();
        await expect(solo_group.getByRole('radio', { name: 'PFL' })).toBeChecked();

        await solo_group.getByRole('radio', { name: 'SIP' }).click();
        await expect(solo_group.getByRole('radio', { name: 'SIP' })).toBeChecked();
    });

    test('Can select different editing tools', async ({ page }) => {
        const tools = page.getByRole('radiogroup', { name: 'Editing tools' });

        await expect(tools.getByRole('radio', { name: /Select/ })).toBeChecked();

        await tools.getByRole('radio', { name: /Draw/ }).click();
        await expect(tools.getByRole('radio', { name: /Draw/ })).toBeChecked();

        await tools.getByRole('radio', { name: /Marquee/ }).click();
        await expect(tools.getByRole('radio', { name: /Marquee/ })).toBeChecked();

        await tools.getByRole('radio', { name: /Cut/ }).click();
        await expect(tools.getByRole('radio', { name: /Cut/ })).toBeChecked();

        await tools.getByRole('radio', { name: /Select/ }).click();
        await expect(tools.getByRole('radio', { name: /Select/ })).toBeChecked();
    });

    test('Can toggle background capture', async ({ page }) => {
        await open_playback_options(page);
        const capture = page.getByRole('button', { name: 'Background Capture' });
        await expect(capture).toHaveAttribute('aria-pressed', 'false');

        await capture.click();
        await expect(capture).toHaveAttribute('aria-pressed', 'true');

        await capture.click();
        await expect(capture).toHaveAttribute('aria-pressed', 'false');
    });

    test('Can toggle ripple editing', async ({ page }) => {
        const ripple = page.getByRole('button', { name: 'Toggle ripple editing' });
        await expect(ripple).toHaveAttribute('aria-pressed', 'false');

        await ripple.click();
        await expect(ripple).toHaveAttribute('aria-pressed', 'true');

        await ripple.click();
        await expect(ripple).toHaveAttribute('aria-pressed', 'false');
    });

    test('Undo button becomes enabled after an action', async ({ page }) => {
        const undo = page.getByRole('button', { name: 'Undo', exact: true });
        const track_list = page.getByRole('grid', { name: /Track list/i });

        await expect(track_list.getByRole('row', { name: /MIDI/i })).toHaveCount(0);

        await page.keyboard.press(`${MOD}+k`);
        await page.getByPlaceholder('Type a command...', { exact: true }).fill('Add MIDI Track');
        await page.getByRole('option', { name: 'Add MIDI Track' }).click();

        await expect(track_list.getByRole('row', { name: /MIDI/i }).first()).toBeVisible();
        await expect(undo).toBeEnabled();
    });
});
