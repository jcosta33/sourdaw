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
const HEIGHTS = [656, 760] as const;

const EQ_BANDS = ['low', 'mid', 'high'] as const;

/** Each effect the chain can choose, with its knobs and whether it has a picture. */
const EFFECTS = [
    { effect: 'Voice', picture: true, knobs: ['Voice drive'] },
    { effect: 'Distortion', picture: true, knobs: ['Distortion drive', 'Distortion tone', 'Distortion mix'] },
    {
        effect: 'Compressor',
        picture: true,
        knobs: [
            'Compressor threshold',
            'Compressor ratio',
            'Compressor attack',
            'Compressor release',
            'Compressor mix',
        ],
    },
    { effect: 'Reverb', picture: false, knobs: ['Reverb decay', 'Reverb mix'] },
    { effect: 'Delay', picture: true, knobs: ['Delay time', 'Delay feedback', 'Delay mix'] },
    { effect: 'Chorus', picture: true, knobs: ['Chorus rate', 'Chorus depth', 'Chorus mix'] },
    { effect: 'Phaser', picture: true, knobs: ['Phaser rate', 'Phaser depth', 'Phaser mix'] },
    {
        effect: 'EQ',
        picture: true,
        knobs: EQ_BANDS.flatMap((band) => [`EQ ${band} frequency`, `EQ ${band} gain`, `EQ ${band} Q`]),
    },
    { effect: 'Output', picture: false, knobs: ['Output width', 'Output master'] },
] as const;

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

function chain(page: Page): Locator {
    return fermenter(page).getByRole('group', { name: 'Effect chain', exact: true });
}

function chainKey(page: Page, effect: string): Locator {
    return chain(page).getByRole('button', { name: new RegExp(`^${effect},`, 'u') });
}

function knobRow(page: Page, effect: string): Locator {
    return fermenter(page).getByRole('group', { name: `${effect} controls`, exact: true });
}

function picture(page: Page): Locator {
    return fermenter(page).locator('[data-effect-display]');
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

async function openEffectsTab(page: Page, theme: (typeof THEMES)[number] = 'dark'): Promise<void> {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await setupWorkspace(page, {
        localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
    });
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Fermenter' });
    await fermenter(page).getByRole('tab', { name: 'Effects', exact: true }).click();
    await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
}

/** The keys, their words, knob names, values and picture labels that are cut off. */
async function cutText(page: Page): Promise<string[]> {
    const texts = fermenter(page).locator(
        '[role="tabpanel"] button, [role="tabpanel"] button > span, [data-slot="device-knob"] > span, [data-effect-display] span'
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
async function drawnColours(page: Page): Promise<number> {
    return picture(page)
        .locator('canvas')
        .evaluate((canvas) => {
            if (!(canvas instanceof HTMLCanvasElement)) {
                throw new TypeError('Expected the effect canvas');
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

/** The knobs of the chosen effect that Tab, pressed from its chain key, never reaches. */
async function unreached(page: Page, effect: string, knobs: readonly string[]): Promise<string[]> {
    const missing = new Set(knobs);
    await chainKey(page, effect).focus();
    // Enough presses to pass the rest of the chain, the reverb keys and every knob.
    for (let press = 0; press < 24 && missing.size > 0; press++) {
        await page.keyboard.press('Tab');
        const focused = await page.evaluate(() => {
            const element = document.activeElement;
            return element?.getAttribute('role') === 'slider' ? element.getAttribute('aria-label') : null;
        });
        if (focused) {
            missing.delete(focused);
        }
    }
    return [...missing];
}

test.describe('Fermenter Effects tab', () => {
    test.beforeEach(() => {
        test.setTimeout(120000);
    });

    for (const height of HEIGHTS) {
        test(`lays its parts out on one left edge at 1200 by ${height}`, async ({ page }) => {
            await openEffectsTab(page);
            await openAt(page, 1200, height);
            const origin = await box(fermenter(page));
            const keys = await box(chain(page));
            const screen = await box(picture(page));
            const knobs = await box(knobRow(page, 'Distortion'));

            for (const part of [keys, screen, knobs]) {
                within(part.left - origin.left, 16);
            }
            within(keys.left + keys.width - origin.left, 784);
            within(screen.left + screen.width - origin.left, 784);
            within(screen.top - (keys.top + keys.height), 14);
            within(knobs.top - (screen.top + screen.height), 14);
            expect(screen.height).toBeGreaterThanOrEqual(120);
            within((await box(chainKey(page, 'Distortion'))).height, 40);
            expect(await cutText(page)).toEqual([]);

            await chainKey(page, 'Reverb').click();
            await expect(picture(page)).toHaveCount(0);
            within((await box(knobRow(page, 'Reverb'))).top - (keys.top + keys.height), 14);
        });
    }

    test('wraps the chain in columns and cuts nothing at 320 wide', async ({ page }) => {
        await openEffectsTab(page);
        await openAt(page, 320, 656);
        const voice = await box(chainKey(page, 'Voice'));
        const output = await box(chainKey(page, 'Output'));
        expect(output.top).toBeGreaterThan(voice.top);

        for (const { effect } of EFFECTS) {
            await chainKey(page, effect).click();
            expect(await cutText(page), effect).toEqual([]);
        }
    });

    test('stands the EQ’s three bands side by side, a groove 18px from each, at 1200 by 656', async ({ page }) => {
        await openEffectsTab(page);
        await openAt(page, 1200, 656);
        await chainKey(page, 'EQ').click();
        const origin = await box(fermenter(page));
        const bands = knobRow(page, 'EQ');
        const [low, mid, high] = await Promise.all(
            ['Low', 'Mid', 'High'].map((name) => box(bands.getByRole('group', { name, exact: true })))
        );

        within(low!.left - origin.left, 16);
        within(mid!.top, low!.top);
        within(high!.top, low!.top);
        // 18px, the 2px groove, and 18px again.
        within(mid!.left - (low!.left + low!.width), 38);
        within(high!.left - (mid!.left + mid!.width), 38);
        expect((await box(picture(page))).height).toBeGreaterThanOrEqual(120);
    });

    test('drags each EQ handle at 320 wide', async ({ page }) => {
        await openEffectsTab(page);
        await openAt(page, 320, 656);
        await chainKey(page, 'EQ').click();
        await picture(page).scrollIntoViewIfNeeded();

        for (const [band, name] of [
            ['low', 'Low'],
            ['mid', 'Mid'],
            ['high', 'High'],
        ] as const) {
            // The name stands beside the dot, so a press on it is nearest that band's handle.
            const label = await box(picture(page).getByText(name, { exact: true }));
            const x = label.left + label.width / 2;
            const y = label.top + label.height / 2;
            await page.mouse.move(x, y);
            await page.mouse.down();
            await page.mouse.move(x, y - 20, { steps: 4 });
            await page.mouse.up();

            const gain = fermenter(page).getByRole('slider', { name: `EQ ${band} gain`, exact: true });
            await expect.poll(async () => Number(await gain.getAttribute('aria-valuenow')), band).toBeGreaterThan(0);
        }
    });

    for (const width of [1200, 320]) {
        test(`reaches every knob of each effect by Tab at ${width} wide`, async ({ page }) => {
            await openEffectsTab(page);
            await openAt(page, width, 656);

            for (const { effect, knobs } of EFFECTS) {
                await chainKey(page, effect).click();
                expect(await unreached(page, effect, knobs), effect).toEqual([]);
            }
        });
    }

    for (const theme of THEMES) {
        test(`draws each picture in the ${theme} theme`, async ({ page }) => {
            await openEffectsTab(page, theme);
            await openAt(page, 1200, 656);

            for (const { effect, picture: pictured } of EFFECTS) {
                await chainKey(page, effect).click();
                if (pictured) {
                    await expect.poll(() => drawnColours(page), effect).toBeGreaterThan(2);
                } else {
                    await expect(picture(page)).toHaveCount(0);
                }
            }
        });
    }

    test('keeps the chosen key and the picture under forced colours', async ({ page }) => {
        await openEffectsTab(page);
        await page.emulateMedia({ forcedColors: 'active' });
        await openAt(page, 1200, 656);
        const foot = (effect: string) =>
            chainKey(page, effect).evaluate((element) => {
                const style = getComputedStyle(element, '::after');
                return style.content === 'none' ? 'none' : style.height;
            });
        await page.mouse.move(0, 0);

        await expect.poll(() => foot('Distortion')).toBe('3px');
        expect(await foot('Compressor')).toBe('none');
        await expect(picture(page)).toHaveCSS('outline-style', 'solid');
        await expect.poll(() => drawnColours(page)).toBeGreaterThan(1);
    });
});
