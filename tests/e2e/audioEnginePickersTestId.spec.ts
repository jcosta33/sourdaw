import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { choose_view_entry, launch_new_project, setupWorkspace } from './e2eUtils';

// ---------------------------------------------------------------------------
// AudioEngine device pickers — Preferences → Audio.
//
// Closes a coverage gap: AudioEngine renders AudioDevicePicker, MidiDevicePicker,
// PluginScanSettings, and PluginBrowser, but no E2E asserted a state change on
// any of them. In a plain browser (Playwright Chromium, with no `window.sourdaw`
// bridge installed) the plugin-scanning surfaces gate on `hasPluginScanning` /
// `hasNativePlugins` (desktop-only) and say that scanning requires the desktop
// app instead.
// MidiDevicePicker's branch depends on Web MIDI permission, which headless
// Chromium denies; its render state is indeterminate there (neither the live
// picker nor the unsupported empty state is reliably reached), so it is not
// asserted here.
//
// AudioDevicePicker is the one surface that stays live in-browser: it enumerates
// `navigator.mediaDevices` on mount with `loading=true`, then settles to
// `loading=false` once enumeration resolves. The output select's `disabled`
// attribute tracks that flag, so the refresh-driven loading → loaded round-trip
// is a real, DOM-observable state change — not a static existence check.
// ---------------------------------------------------------------------------

const ENUMERATION_RELEASE_KEY = '__sourdawReleaseHeldEnumeration';

// Wraps `enumerateDevices` so every call made after this point waits on one
// gate before delegating to the browser's real implementation. Install it only
// once the mount-time enumeration has settled, so that call is never held.
async function holdNextEnumeration(page: Page): Promise<void> {
    await page.evaluate((releaseKey) => {
        const mediaDevices = navigator.mediaDevices;
        const original = mediaDevices.enumerateDevices.bind(mediaDevices);
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        mediaDevices.enumerateDevices = async () => {
            await gate;
            return original();
        };
        Reflect.set(window, releaseKey, release);
    }, ENUMERATION_RELEASE_KEY);
}

async function releaseHeldEnumeration(page: Page): Promise<void> {
    await page.evaluate((releaseKey) => {
        const release: unknown = Reflect.get(window, releaseKey);
        if (typeof release !== 'function') {
            throw new TypeError('No held enumeration to release');
        }
        release();
    }, ENUMERATION_RELEASE_KEY);
}

test.describe('AudioEngine pickers', () => {
    test.beforeEach(async ({ page }) => {
        await setupWorkspace(page);
        await launch_new_project(page);
        await choose_view_entry(page, 'toggle-preferences');
        const dialog = page.getByRole('dialog').filter({ hasText: /Preferences/i });
        await dialog.waitFor({ state: 'visible', timeout: 5000 });
        await dialog.getByRole('button', { name: 'Audio', exact: true }).click();
    });

    test.afterEach(async ({ page }) => {
        await page.keyboard.press('Escape');
    });

    test('Refresh audio devices drives the select disabled→enabled loading cycle', async ({ page }) => {
        const dialog = page.getByRole('dialog').filter({ hasText: /Preferences/i });
        const outputSelect = dialog.getByRole('combobox', { name: 'Audio output device' });
        const refresh = dialog.getByRole('button', { name: 'Refresh audio devices' });

        // Wait for the mount-time enumeration to settle so the test starts from
        // a known loaded state.
        await expect(outputSelect).toBeEnabled({ timeout: 10_000 });
        await expect(refresh).toBeEnabled();

        // Clicking refresh sets `loading=true` synchronously (AudioDevicePicker
        // line 28), which disables the select; enumeration then resolves and
        // flips loading back to false. Real enumeration can finish before
        // Playwright samples the select, so the gate installed below holds the
        // refresh's `navigator.mediaDevices.enumerateDevices()` open until the
        // disabled half has been asserted, then delegates to the real call.
        // Capturing both halves of that round-trip proves the loading flag
        // actually drives the select, instead of a trivial always-enabled
        // assertion that would pass with the flag removed.
        await holdNextEnumeration(page);
        await refresh.click();
        await expect(outputSelect).toBeDisabled();
        await releaseHeldEnumeration(page);
        await expect(outputSelect).toBeEnabled({ timeout: 10_000 });
    });

    test('Plugin scanning surfaces the desktop-only unavailable state', async ({ page }) => {
        // hasPluginScanning is desktop-only, so PluginScanSettings renders only
        // the reason in-browser. Assert the conditional copy that only renders
        // when scanning is unavailable, and that no scan key is offered.
        const dialog = page.getByRole('dialog').filter({ hasText: /Preferences/i });
        await expect(dialog.getByText('Plugin scanning requires the desktop app')).toBeVisible();
        await expect(dialog.getByRole('button', { name: 'Scan Now' })).toHaveCount(0);
    });
});
