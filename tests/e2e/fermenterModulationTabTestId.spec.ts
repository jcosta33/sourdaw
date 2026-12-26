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

const GROUPS = ['Contour', 'Steps', 'Chaos', 'Glide'];
const KNOBS = [
    'MSEG to filter',
    'Step sequencer rate',
    'Step sequencer to pitch',
    'Chaos amount',
    'Chaos speed',
    'Oscillator drift',
    'Portamento time',
];
const THEMES = ['dark', 'light'] as const;

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

function group(page: Page, name: string): Locator {
    return fermenter(page).getByRole('group', { name, exact: true });
}

function picture(page: Page, title: 'Contour' | 'Steps'): Locator {
    return fermenter(page).locator(`[data-modulation-picture="${title}"]`);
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

async function openModulationTab(page: Page, theme: (typeof THEMES)[number] = 'dark'): Promise<void> {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await setupWorkspace(page, {
        localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
    });
    await launch_new_project(page);
    await open_browser_instrument({ page, instrument: 'Fermenter' });
    await fermenter(page).getByRole('tab', { name: 'Modulation', exact: true }).click();
    await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
}

/** The group names, keys, knob names, values and picture labels that are cut off. */
async function cutText(page: Page): Promise<string[]> {
    const texts = fermenter(page).locator(
        '[role="tabpanel"] h3, [role="tabpanel"] button, [data-slot="device-knob"] > span, [data-modulation-picture] span'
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

/** Every knob and glide key can be scrolled to and holds the point at its centre. */
async function expectAllReachable(page: Page): Promise<void> {
    const controls = [
        ...KNOBS.map((name) => fermenter(page).getByRole('slider', { name, exact: true })),
        ...['Always', 'Legato'].map((name) => group(page, 'Glide mode').getByRole('button', { name, exact: true })),
    ];
    for (const control of controls) {
        await control.scrollIntoViewIfNeeded();
        await control.click({ trial: true });
    }
}

test.describe('Fermenter Modulation tab', () => {
    test.beforeEach(() => {
        test.setTimeout(120000);
    });

    for (const height of [656, 760]) {
        test(`lays its parts out on one left edge at 1200 by ${height}`, async ({ page }) => {
            await openModulationTab(page);
            await openAt(page, 1200, height);
            const origin = await box(fermenter(page));
            const contour = await box(picture(page, 'Contour'));
            const steps = await box(picture(page, 'Steps'));
            const [first, ...others] = await Promise.all(GROUPS.map((name) => box(group(page, name))));

            within(contour.left - origin.left, 16);
            within(first!.left - origin.left, 16);
            within(steps.left - (contour.left + contour.width), 18);
            within(steps.left + steps.width - origin.left, 784);
            within(contour.width, steps.width);
            within(steps.top, contour.top);
            within(first!.top - (contour.top + contour.height), 14);
            for (const other of others) {
                within(other.top, first!.top);
            }
            const last = others.at(-1)!;
            within(last.left + last.width - origin.left, 784);
            expect(contour.height).toBeGreaterThanOrEqual(120);
            // The tab is filled to the foot of the editor, 16px of padding below it.
            const editor = await box(fermenter(page).getByRole('region', { name: 'Fermenter editor controls' }));
            const lowest = Math.max(first!.top + first!.height, last.top + last.height);
            within(editor.top + editor.height - lowest, 16);
            expect(await cutText(page)).toEqual([]);
        });
    }

    test('wraps by whole group, cuts nothing and reaches every control at 320 wide', async ({ page }) => {
        await openModulationTab(page);
        await openAt(page, 320, 656);
        const contour = await box(picture(page, 'Contour'));
        const steps = await box(picture(page, 'Steps'));
        const chaos = await box(group(page, 'Chaos'));
        const glide = await box(group(page, 'Glide'));

        expect(steps.top).toBeGreaterThanOrEqual(contour.top + contour.height);
        within(steps.left, contour.left);
        expect(glide.top).toBeGreaterThanOrEqual(chaos.top + chaos.height);
        within((await box(group(page, 'Contour'))).left, contour.left);
        within(glide.left, contour.left);
        expect(await cutText(page)).toEqual([]);
        await expectAllReachable(page);
    });

    for (const theme of THEMES) {
        test(`lights a curve only while its amount is up in the ${theme} theme`, async ({ page }) => {
            await openModulationTab(page, theme);
            await openAt(page, 1200, 656);
            const curve = picture(page, 'Steps').locator('[data-curve]');
            const stroke = () => curve.evaluate((element) => getComputedStyle(element).stroke);
            const resting = await stroke();
            const rate = fermenter(page).getByRole('slider', { name: 'Step sequencer rate', exact: true });
            await rate.focus();
            await expect(page.getByRole('tooltip')).toHaveText('Rate has no effect while Pitch is at 0%.');

            const pitch = fermenter(page).getByRole('slider', { name: 'Step sequencer to pitch', exact: true });
            await pitch.press('ArrowUp');
            await expect.poll(stroke).not.toBe(resting);
            await expect(rate).not.toHaveAttribute('aria-describedby');
        });
    }

    test('keeps the curves, the grooves and the pictures under forced colours', async ({ page }) => {
        await openModulationTab(page);
        await openAt(page, 1200, 656);
        const stroke = (title: 'Contour' | 'Steps') =>
            picture(page, title)
                .locator('[data-curve]')
                .evaluate((element) => getComputedStyle(element).stroke);
        const ownColours = { Contour: await stroke('Contour'), Steps: await stroke('Steps') };
        await page.emulateMedia({ forcedColors: 'active' });
        for (const title of ['Contour', 'Steps'] as const) {
            await expect(picture(page, title)).toHaveCSS('outline-style', 'solid');
            // The curve takes a system colour in place of its token.
            await expect.poll(() => stroke(title)).not.toBe(ownColours[title]);
        }
        const grooves = fermenter(page).locator('[role="tabpanel"] div[aria-hidden="true"].h-0\\.5');
        await expect(grooves).toHaveCount(3);
        for (const groove of await grooves.all()) {
            // Its gradient gives way to one solid system colour.
            await expect(groove).toHaveCSS('background-image', 'none');
            await expect(groove).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        }
        await expectAllReachable(page);
    });
});
