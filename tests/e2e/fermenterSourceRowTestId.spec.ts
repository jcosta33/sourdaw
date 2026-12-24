import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;

const NOT_SQUARE = "Only the Analog engine's square wave uses Width.";
const UNISON = 'No effect while Unison has more than one voice.';
const GROUP_NAMES = ['Source', 'Unison', 'Noise'];

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

function group(page: Page, name: string): Locator {
    return fermenter(page).getByRole('group', { name, exact: true });
}

/** Drags the width handle until the window is as wide as asked. */
async function setWindowWidth(page: Page, width: number): Promise<void> {
    const dialog = fermenter(page);
    const handle = dialog.getByLabel('Resize Fermenter width', { exact: true });
    const windowBox = await dialog.boundingBox();
    const handleBox = await handle.boundingBox();
    if (!windowBox || !handleBox) {
        throw new Error('Expected the Fermenter window and its width handle');
    }
    const x = handleBox.x + handleBox.width / 2;
    const y = handleBox.y + handleBox.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + width - windowBox.width, y, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => Math.round((await dialog.boundingBox())?.width ?? 0)).toBe(width);
}

async function box(locator: Locator): Promise<{ left: number; top: number; width: number; height: number }> {
    return locator.evaluate((element) => {
        const { left, top, width, height } = element.getBoundingClientRect();
        return { left, top, width, height };
    });
}

/** Waits for each group and its controls, so that no measurement runs over an empty set. */
async function findGroups(page: Page, names: string[]): Promise<void> {
    for (const name of names) {
        await expect(group(page, name)).toBeVisible();
        await expect(group(page, name).getByRole('slider').first()).toBeVisible();
    }
    if (names.includes('Noise')) {
        await expect(group(page, 'Noise colour').getByRole('button')).toHaveCount(3);
    }
}

async function chooseEngine(page: Page, name: string): Promise<void> {
    const key = fermenter(page)
        .getByRole('group', { name: 'Oscillator engine' })
        .getByRole('button', { name, exact: true });
    await key.click();
    await expect(key).toHaveAttribute('aria-pressed', 'true');
}

/** The printed names, values and key labels of the row that do not fit their boxes. */
async function cutTexts(page: Page): Promise<string[]> {
    const cut: string[] = [];
    for (const name of GROUP_NAMES) {
        const texts = group(page, name).locator('h3, button, [data-slot="device-knob"] > span');
        for (const text of await texts.all()) {
            if (await text.evaluate((element) => element.scrollWidth > element.clientWidth)) {
                cut.push(`${name}: ${await text.innerText()}`);
            }
        }
    }
    return cut;
}

/** Every pair of knobs or keys of the row that lie over each other. */
async function overlaps(page: Page): Promise<string[]> {
    const parts: Array<{ name: string; left: number; top: number; width: number; height: number }> = [];
    for (const groupName of GROUP_NAMES) {
        const controls = group(page, groupName).locator('[data-slot="device-knob"], button');
        for (const [index, control] of (await controls.all()).entries()) {
            parts.push({ name: `${groupName} ${index}`, ...(await box(control)) });
        }
    }
    return parts.flatMap((first, index) =>
        parts
            .slice(index + 1)
            .filter(
                (second) =>
                    first.left < second.left + second.width - 0.5 &&
                    second.left < first.left + first.width - 0.5 &&
                    first.top < second.top + second.height - 0.5 &&
                    second.top < first.top + first.height - 0.5
            )
            .map((second) => `${first.name} over ${second.name}`)
    );
}

test.describe('Fermenter Source, Unison and Noise', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Fermenter' });
    });

    test('lays the three groups out to their places in a wide window', async ({ page }) => {
        await setWindowWidth(page, 1200);
        await findGroups(page, GROUP_NAMES);
        const origin = await box(fermenter(page));
        const source = await box(group(page, 'Source'));
        const unison = await box(group(page, 'Unison'));
        const noise = await box(group(page, 'Noise'));
        const colours = await box(group(page, 'Noise colour'));
        const dial = await box(
            fermenter(page).getByRole('slider', { name: 'Level', exact: true }).locator('.rounded-full').first()
        );

        expect(Math.abs(source.left - origin.left - 16)).toBeLessThanOrEqual(1);
        // Each groove is 2px with 18px either side, so a group starts 38px after the one before it ends.
        expect(Math.abs(unison.left - (source.left + source.width) - 38)).toBeLessThanOrEqual(1);
        expect(Math.abs(source.left + source.width + 18 - origin.left - 339)).toBeLessThanOrEqual(2);
        expect(Math.abs(unison.left + unison.width + 18 - origin.left - 606)).toBeLessThanOrEqual(2);
        expect(Math.abs(noise.left - origin.left - 626)).toBeLessThanOrEqual(1);
        expect(Math.abs(noise.width - 158)).toBeLessThanOrEqual(1);
        expect(Math.abs(noise.left + noise.width - origin.left - 784)).toBeLessThanOrEqual(1);
        expect(Math.abs(colours.width - 74)).toBeLessThanOrEqual(1);
        expect(Math.abs(colours.height - 74)).toBeLessThanOrEqual(1);
        const keys = await group(page, 'Noise colour').getByRole('button').all();
        const keyBoxes = await Promise.all(keys.map((key) => box(key)));
        expect(keyBoxes).toHaveLength(3);
        for (const key of keyBoxes) {
            expect(Math.abs(key.height - 22)).toBeLessThanOrEqual(1);
        }
        const centres = keyBoxes.map((key) => key.top + key.height / 2);
        for (const [index, centre] of centres.slice(1).entries()) {
            expect(centre - (centres[index] ?? centre)).toBeGreaterThanOrEqual(23.9);
        }
        expect(Math.abs(dial.width - 38)).toBeLessThanOrEqual(1);
        expect(Math.abs(unison.top - source.top)).toBeLessThanOrEqual(1);
        expect(Math.abs(noise.top - source.top)).toBeLessThanOrEqual(1);
    });

    test('keeps every name and value whole, and nothing over anything, in the narrowest window', async ({ page }) => {
        await setWindowWidth(page, 320);
        const editor = fermenter(page).getByRole('region', { name: 'Fermenter editor controls' });
        await findGroups(page, GROUP_NAMES);

        expect(await cutTexts(page)).toEqual([]);
        expect(await overlaps(page)).toEqual([]);
        expect(await editor.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
        const source = await box(group(page, 'Source'));
        const unison = await box(group(page, 'Unison'));
        const noise = await box(group(page, 'Noise'));
        expect(unison.top).toBeGreaterThanOrEqual(source.top + source.height);
        expect(noise.top).toBeGreaterThanOrEqual(unison.top + unison.height);
        expect(Math.abs(unison.left - source.left)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(noise.left - source.left)).toBeLessThanOrEqual(0.5);
    });

    test('gives Unison and Noise a line of their own between the narrow and wide layouts', async ({ page }) => {
        // 560px of window leaves the editor between the 24rem and 40rem breakpoints.
        await setWindowWidth(page, 560);
        await findGroups(page, GROUP_NAMES);
        const source = await box(group(page, 'Source'));
        const unison = await box(group(page, 'Unison'));
        const noise = await box(group(page, 'Noise'));

        expect(unison.top).toBeGreaterThanOrEqual(source.top + source.height);
        expect(Math.abs(noise.top - unison.top)).toBeLessThanOrEqual(1);
        expect(noise.left).toBeGreaterThanOrEqual(unison.left + unison.width);
        expect(await cutTexts(page)).toEqual([]);
        expect(await overlaps(page)).toEqual([]);
    });

    test('puts Source and Noise side by side, or one under the other, on an engine without unison', async ({
        page,
    }) => {
        await setWindowWidth(page, 1200);
        await chooseEngine(page, 'FM');
        await findGroups(page, ['Source', 'Noise']);
        await expect(group(page, 'Unison')).toHaveCount(0);
        let source = await box(group(page, 'Source'));
        let noise = await box(group(page, 'Noise'));

        expect(Math.abs(noise.top - source.top)).toBeLessThanOrEqual(1);
        expect(Math.abs(noise.left - (source.left + source.width) - 38)).toBeLessThanOrEqual(1);
        const ratio = await box(fermenter(page).getByRole('slider', { name: 'fmRatio1', exact: true }));
        expect(ratio.top).toBeGreaterThanOrEqual(noise.top + noise.height);

        await setWindowWidth(page, 320);
        source = await box(group(page, 'Source'));
        noise = await box(group(page, 'Noise'));
        expect(noise.top).toBeGreaterThanOrEqual(source.top + source.height);
        expect(await cutTexts(page)).toEqual([]);
        expect(await overlaps(page)).toEqual([]);
    });

    test('tabs through Source, Unison and Noise in the order they are drawn', async ({ page }) => {
        const dialog = fermenter(page);
        await findGroups(page, GROUP_NAMES);
        const slider = (name: string) => dialog.getByRole('slider', { name, exact: true });
        const colour = (name: string) => group(page, 'Noise colour').getByRole('button', { name, exact: true });
        const order = [
            slider('Level'),
            slider('Coarse'),
            slider('Fine'),
            slider('Pulse width'),
            slider('Voices'),
            slider('Detune'),
            slider('Spread'),
            slider('Noise level'),
            colour('White'),
            colour('Pink'),
            colour('Brown'),
        ];

        await slider('Level').focus();
        for (const next of order.slice(1)) {
            await page.keyboard.press('Tab');
            await expect(next).toBeFocused();
        }
    });

    test('keeps the chosen noise colour and a dimmed Width apart under forced colours', async ({ page }) => {
        await page.emulateMedia({ forcedColors: 'active' });
        await findGroups(page, GROUP_NAMES);
        const colour = (name: string) => group(page, 'Noise colour').getByRole('button', { name, exact: true });
        const paint = (locator: Locator) =>
            locator.evaluate((element) => {
                const style = getComputedStyle(element);
                return `${style.color} ${style.backgroundColor} ${style.borderColor} ${style.outlineStyle}`;
            });
        await colour('Pink').click();
        await expect(colour('Pink')).toHaveAttribute('aria-pressed', 'true');
        await page.mouse.move(0, 0);

        await expect.poll(async () => (await paint(colour('Pink'))) !== (await paint(colour('Brown')))).toBe(true);
        // Width is dimmed on the Wavetable engine; its dial must still be there to see and to set.
        const dial = fermenter(page)
            .getByRole('slider', { name: 'Pulse width', exact: true })
            .locator('.rounded-full')
            .first();
        await expect(dial).toBeVisible();
        expect((await box(dial)).width).toBeGreaterThan(30);
    });

    test('dims Width with its reason, and lets it be set, until the Analog square plays alone', async ({ page }) => {
        const dialog = fermenter(page);
        const width = dialog.getByRole('slider', { name: 'Pulse width', exact: true });
        const tooltip = page.getByRole('tooltip');

        await expect(width).toHaveAccessibleDescription(NOT_SQUARE);
        await width.focus();
        await expect(tooltip).toHaveText(NOT_SQUARE);
        await page.keyboard.press('Escape');
        await expect(tooltip).toHaveCount(0);
        await expect(dialog).toBeVisible();
        await page.keyboard.press('ArrowUp');
        await expect(width).toHaveAttribute('aria-valuenow', /^0\.51/u);

        await dialog
            .getByRole('group', { name: 'Oscillator engine' })
            .getByRole('button', { name: 'Analog', exact: true })
            .click();
        await dialog
            .getByRole('group', { name: 'Oscillator waveform' })
            .getByRole('button', { name: 'Square', exact: true })
            .click();
        await expect(width).not.toHaveAttribute('aria-describedby');

        await dialog.getByRole('slider', { name: 'Voices', exact: true }).focus();
        await page.keyboard.press('ArrowUp');
        await expect(width).toHaveAccessibleDescription(UNISON);
        await width.hover();
        await expect(tooltip).toHaveText(UNISON);
    });

    test('shows a whole voice count after a scene morph and steps from it', async ({ page }) => {
        const dialog = fermenter(page);
        await dialog.getByRole('tab', { name: 'Scene Morph', exact: true }).click();
        const pad = dialog.locator('canvas').filter({ visible: true }).last();
        const padBox = await pad.boundingBox();
        if (!padBox) {
            throw new Error('Expected the scene morph pad');
        }
        await page.mouse.click(padBox.x + padBox.width * 0.6, padBox.y + 1);
        await dialog.getByRole('tab', { name: 'Oscillator', exact: true }).click();
        const voices = dialog.getByRole('slider', { name: 'Voices', exact: true });

        await expect(voices).toHaveAttribute('aria-valuenow', /^\d+$/u);
        const shown = Number(await voices.getAttribute('aria-valuenow'));
        expect(shown).toBeGreaterThan(1);
        await expect(group(page, 'Unison').getByText(String(shown), { exact: true })).toBeVisible();
        await voices.focus();
        await page.keyboard.press('ArrowRight');
        await expect(voices).toHaveAttribute('aria-valuenow', String(shown + 1));
    });
});
