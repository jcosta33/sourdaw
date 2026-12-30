import { expect, test } from './e2eTest';
import {
    launch_new_project,
    open_browser_instrument,
    PREFERENCES_STORAGE_KEY,
    raise_device_window,
    setupWorkspace,
} from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;

const THEMES = ['dark', 'light'] as const;

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

function group(page: Page, name: string): Locator {
    return fermenter(page).getByRole('group', { name, exact: true });
}

function picture(page: Page, which: 'envelope' | 'lfo'): Locator {
    return fermenter(page).locator(`[data-${which}-display]`);
}

async function box(locator: Locator): Promise<{ left: number; top: number; width: number; height: number }> {
    return locator.evaluate((element) => {
        const { left, top, width, height } = element.getBoundingClientRect();
        return { left, top, width, height };
    });
}

function within(actual: number, expected: number): void {
    expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);
}

/** Drags a resize handle by whole pixels, which the window follows one for one. */
async function dragHandle(page: Page, axis: 'width' | 'height', delta: number): Promise<void> {
    if (delta === 0) {
        return;
    }
    const handle = fermenter(page).getByLabel(`Resize Fermenter ${axis}`, { exact: true });
    const handleBox = await box(handle);
    const x = Math.round(handleBox.left + handleBox.width / 2);
    const y = Math.round(handleBox.top + handleBox.height / 2);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(axis === 'width' ? x + delta : x, axis === 'height' ? y + delta : y, { steps: 4 });
    await page.mouse.up();
}

async function openAt(page: Page, width: number, height: number): Promise<void> {
    await raise_device_window(page, 'Fermenter');
    await dragHandle(page, 'height', height - (await box(fermenter(page))).height);
    await dragHandle(page, 'width', width - (await box(fermenter(page))).width);
    await expect
        .poll(async () => {
            const size = await box(fermenter(page));
            return [size.width, size.height];
        })
        .toEqual([width, height]);
    await page.evaluate(async () => {
        await document.fonts.ready;
    });
}

async function openEnvelopesTab(page: Page, theme: (typeof THEMES)[number] = 'dark'): Promise<void> {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await setupWorkspace(page, {
        localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
    });
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Fermenter' });
    await fermenter(page).getByRole('tab', { name: 'Envelopes', exact: true }).click();
    await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
}

/** The group names, keys, knob names, values and picture labels that are cut off. */
async function cutText(page: Page): Promise<string[]> {
    const texts = fermenter(page).locator(
        '[role="tabpanel"] h3, [role="tabpanel"] button, [data-slot="device-knob"] > span, [data-envelope-display] span, [data-lfo-display] span'
    );
    await expect(texts.first()).toBeVisible();
    return texts.evaluateAll((elements) =>
        elements.flatMap((element) => {
            const panel = element.closest('[role="tabpanel"]');
            if (!panel) {
                return [`${element.textContent} outside the tab`];
            }
            const outer = panel.getBoundingClientRect();
            const inner = element.getBoundingClientRect();
            const inside = inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5;
            // A span that is not a box of its own reports no width to overflow.
            const whole = element.clientWidth === 0 || element.scrollWidth <= element.clientWidth;
            return inside && whole ? [] : [element.textContent ?? ''];
        })
    );
}

/** Whether the canvas holds more than one colour, so that something is drawn on it. */
async function drawnColours(page: Page, which: 'envelope' | 'lfo'): Promise<number> {
    return picture(page, which)
        .locator('canvas')
        .evaluate((canvas) => {
            if (!(canvas instanceof HTMLCanvasElement)) {
                throw new TypeError('Expected a canvas');
            }
            const context = canvas.getContext('2d');
            if (!context || canvas.width === 0) {
                return 0;
            }
            const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
            const seen = new Set<string>();
            for (let index = 0; index < data.length; index += 4) {
                seen.add(data.slice(index, index + 4).join());
            }
            return seen.size;
        });
}

test.describe('Fermenter Envelopes tab', () => {
    test.beforeEach(() => {
        test.setTimeout(120000);
    });

    for (const height of [656, 760]) {
        test(`lays its parts out on one left edge at 1200 by ${height}`, async ({ page }) => {
            await openEnvelopesTab(page);
            await openAt(page, 1200, height);
            const origin = await box(fermenter(page));
            const keys = await box(group(page, 'Envelope to edit'));
            const envelope = await box(picture(page, 'envelope'));
            const amp = await box(group(page, 'Amp envelope'));
            const filter = await box(group(page, 'Filter envelope'));
            const lfo = await box(group(page, 'LFO'));
            const wave = await box(picture(page, 'lfo'));

            for (const part of [keys, envelope, amp, lfo]) {
                within(part.left - origin.left, 16);
            }
            within(envelope.left + envelope.width - origin.left, 784);
            within(filter.left + filter.width - origin.left, 784);
            within(wave.left + wave.width - origin.left, 784);
            within(keys.height, 28);
            within(envelope.top - (keys.top + keys.height), 10);
            within(amp.top - (envelope.top + envelope.height), 14);
            within(filter.top, amp.top);
            within(filter.width, amp.width);
            within(wave.top, lfo.top);
            within(wave.height, lfo.height);
            expect(envelope.height).toBeGreaterThanOrEqual(150);
            expect(wave.height).toBeGreaterThanOrEqual(74);
            const knob = fermenter(page).getByRole('slider', { name: 'Amp attack', exact: true });
            within((await box(knob)).width, 38);
            expect(await cutText(page)).toEqual([]);
        });
    }

    test('stacks its groups and shows the whole release at 320 wide', async ({ page }) => {
        await openEnvelopesTab(page);
        await openAt(page, 320, 656);
        const amp = await box(group(page, 'Amp envelope'));
        const filter = await box(group(page, 'Filter envelope'));
        const lfo = await box(group(page, 'LFO'));
        const wave = await box(picture(page, 'lfo'));
        const envelope = await box(picture(page, 'envelope'));
        const release = await box(picture(page, 'envelope').getByText('Release', { exact: true }));

        expect(filter.top).toBeGreaterThanOrEqual(amp.top + amp.height);
        expect(wave.top).toBeGreaterThanOrEqual(lfo.top + lfo.height);
        within(wave.height, 74);
        expect(release.left + release.width).toBeLessThanOrEqual(envelope.left + envelope.width);
        const knobWidth = (await box(group(page, 'Amp envelope').locator('[data-slot="device-knob"]').first())).width;
        expect(knobWidth).toBeGreaterThanOrEqual(38);
        expect(amp.width / 4).toBeGreaterThanOrEqual(48);
        expect(await cutText(page)).toEqual([]);
    });

    for (const theme of THEMES) {
        test(`draws both pictures in the ${theme} theme`, async ({ page }) => {
            await openEnvelopesTab(page, theme);
            await openAt(page, 1200, 760);

            await expect.poll(() => drawnColours(page, 'envelope')).toBeGreaterThan(2);
            await expect.poll(() => drawnColours(page, 'lfo')).toBeGreaterThan(1);
            await group(page, 'Envelope to edit').getByRole('button', { name: 'Filter', exact: true }).click();
            await expect(
                fermenter(page).getByRole('img', { name: /^Envelopes, Filter envelope to drag/u })
            ).toBeVisible();
        });
    }

    test('keeps chosen keys and the pictures under forced colours', async ({ page }) => {
        await openEnvelopesTab(page);
        await page.emulateMedia({ forcedColors: 'active' });
        await openAt(page, 1200, 760);
        const foot = (name: string, key: string) =>
            group(page, name)
                .getByRole('button', { name: key, exact: true })
                .evaluate((element) => {
                    const style = getComputedStyle(element, '::after');
                    return style.content === 'none' ? 'none' : style.height;
                });
        await page.mouse.move(0, 0);

        await expect.poll(() => foot('Envelope to edit', 'Amp')).toBe('3px');
        expect(await foot('Envelope to edit', 'Filter')).toBe('none');
        expect(await foot('LFO shape', 'Sine')).toBe('3px');
        for (const which of ['envelope', 'lfo'] as const) {
            await expect(picture(page, which)).toHaveCSS('outline-style', 'solid');
            await expect.poll(() => drawnColours(page, which)).toBeGreaterThan(1);
        }
    });
});
