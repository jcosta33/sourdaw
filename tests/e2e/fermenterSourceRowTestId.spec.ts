import { expect, test } from './e2eTest';
import { launch_new_project, open_browser_instrument, setupWorkspace } from './e2eUtils';

type Locator = import('@playwright/test').Locator;
type Page = import('@playwright/test').Page;

const NOT_SQUARE = "Only the Analog engine's square wave uses Width.";
const UNISON = 'No effect while Unison has more than one voice.';
const GROUP_NAMES = ['Source', 'Unison', 'Noise'];
const HEIGHT = 656;
/** What the window takes beside the inspector: its border and inner edges, and in two columns the macro rig. */
const BESIDE_INSPECTOR = { 1: 32, 2: 432 };

function fermenter(page: Page): Locator {
    return page.getByRole('dialog', { name: 'Fermenter', exact: true });
}

function group(page: Page, name: string): Locator {
    return fermenter(page).getByRole('group', { name, exact: true });
}

function editorRegion(page: Page): Locator {
    return fermenter(page).getByRole('region', { name: 'Fermenter editor controls' });
}

function inspector(page: Page): Locator {
    return fermenter(page).getByRole('region', { name: 'Fermenter inspector' });
}

async function box(locator: Locator): Promise<{ left: number; top: number; width: number; height: number }> {
    return locator.evaluate((element) => {
        const { left, top, width, height } = element.getBoundingClientRect();
        return { left, top, width, height };
    });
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

/** Gives the window exactly this width at the drawing's height, and fails if it did not take it. */
async function openAt(page: Page, width: number): Promise<void> {
    await dragHandle(page, 'height', HEIGHT - (await box(fermenter(page))).height);
    await dragHandle(page, 'width', width - (await box(fermenter(page))).width);
    await expect
        .poll(async () => {
            const size = await box(fermenter(page));
            return [size.width, size.height];
        })
        .toEqual([width, HEIGHT]);
    // Text is measured, so the faces it is set in have to be in.
    await page.evaluate(async () => {
        await document.fonts.ready;
    });
}

type Container = 'inspector' | 'editor';

/** The width a container query reads: the inspector's box, or the editor's without its scrollbar. */
async function containerWidth(page: Page, container: Container): Promise<number> {
    if (container === 'inspector') {
        return (await box(inspector(page))).width;
    }
    return editorRegion(page).evaluate((element) => element.clientWidth);
}

/** Sizes the window from a near guess until a container is exactly `target` wide, and fails if it is not. */
async function openWhere(page: Page, container: Container, target: number, guess: number): Promise<void> {
    await openAt(page, guess);
    await openAt(page, guess + Math.round(target - (await containerWidth(page, container))));
    await expect.poll(() => containerWidth(page, container)).toBeCloseTo(target, 0);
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

/** The groups that stand on each line of the row, top line first. */
async function linesOf(page: Page, names: string[]): Promise<string[][]> {
    const lines: Array<{ top: number; names: string[] }> = [];
    for (const name of names) {
        const { top } = await box(group(page, name));
        const line = lines.find((other) => Math.abs(other.top - top) <= 1);
        if (line) {
            line.names.push(name);
        } else {
            lines.push({ top, names: [name] });
        }
    }
    return lines.sort((first, second) => first.top - second.top).map((line) => line.names);
}

/** The printed names, values and key labels of the row that do not fit their boxes. */
async function cutTexts(page: Page, names: string[]): Promise<string[]> {
    const cut: string[] = [];
    for (const name of names) {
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
async function overlaps(page: Page, names: string[]): Promise<string[]> {
    const parts: Array<{ name: string; left: number; top: number; width: number; height: number }> = [];
    for (const groupName of names) {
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

/** The groups whose own knobs do not stand on one line, or whose noise knob has left its colour keys. */
async function tornGroups(page: Page, names: string[]): Promise<string[]> {
    const torn: string[] = [];
    for (const name of names) {
        const knobs = group(page, name).locator('[data-slot="device-knob"]');
        const boxes = await Promise.all((await knobs.all()).map((knob) => box(knob)));
        if (boxes.length === 0) {
            torn.push(`${name}: no knob`);
            continue;
        }
        const first = boxes[0];
        if (boxes.some((knob) => Math.abs(knob.top - first.top) > 1)) {
            torn.push(`${name}: knobs on more than one line`);
        }
        if (name !== 'Noise') {
            continue;
        }
        const colours = await box(group(page, 'Noise colour'));
        const centreApart = Math.abs(first.top + first.height / 2 - (colours.top + colours.height / 2));
        if (first.left + first.width > colours.left || centreApart > 1) {
            torn.push(`${name}: knob not beside its colour keys`);
        }
    }
    return torn;
}

/**
 * The knobs' printed names and values that leave their group, or meet another knob's or the colour keys. Each is
 * as wide as its text, so a caption that is too long never reports itself as cut.
 */
async function strayCaptions(page: Page, names: string[]): Promise<string[]> {
    const stray: string[] = [];
    const parts: Array<{ owner: string; name: string; left: number; top: number; width: number; height: number }> = [];
    for (const groupName of names) {
        const holder = await box(group(page, groupName));
        const knobs = group(page, groupName).locator('[data-slot="device-knob"]');
        for (const [index, knob] of (await knobs.all()).entries()) {
            for (const caption of await knob.locator(':scope > span[aria-hidden="true"]').all()) {
                const name = `${groupName}: ${await caption.innerText()}`;
                const place = await box(caption);
                if (place.left < holder.left - 0.5 || place.left + place.width > holder.left + holder.width + 0.5) {
                    stray.push(`${name} leaves its group`);
                }
                parts.push({ owner: `${groupName} ${index}`, name, ...place });
            }
        }
        if (groupName === 'Noise') {
            const colours = await box(group(page, 'Noise colour'));
            parts.push({ owner: 'colour keys', name: 'the noise colour keys', ...colours });
        }
    }
    for (const [index, first] of parts.entries()) {
        for (const second of parts.slice(index + 1)) {
            // Side by side they need a whole pixel between them.
            const met =
                first.owner !== second.owner &&
                first.left < second.left + second.width + 1 &&
                second.left < first.left + first.width + 1 &&
                first.top < second.top + second.height &&
                second.top < first.top + first.height;
            if (met) {
                stray.push(`${first.name} meets ${second.name}`);
            }
        }
    }
    return stray;
}

/** Nothing cut or astray, nothing over anything, every group in one piece, and no sideways scrolling. */
async function expectWhole(page: Page, names: string[]): Promise<void> {
    expect(await cutTexts(page, names)).toEqual([]);
    expect(await strayCaptions(page, names)).toEqual([]);
    expect(await overlaps(page, names)).toEqual([]);
    expect(await tornGroups(page, names)).toEqual([]);
    expect(await editorRegion(page).evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
}

async function expectColumns(page: Page, columns: 1 | 2): Promise<void> {
    const main = await box(inspector(page));
    const macros = await box(fermenter(page).getByRole('complementary', { name: 'Macro rig' }));
    if (columns === 2) {
        expect(macros.left).toBeGreaterThanOrEqual(main.left + main.width);
    } else {
        expect(macros.top).toBeGreaterThanOrEqual(main.top + main.height);
    }
}

function within(actual: number, expected: number): void {
    expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);
}

/** The two lines between the groups, in the order they are drawn. */
function grooves(page: Page): Locator {
    return group(page, 'Source').locator('xpath=..').locator(':scope > [aria-hidden="true"]');
}

function dial(page: Page, slider: string): Locator {
    return fermenter(page).getByRole('slider', { name: slider, exact: true }).locator('.rounded-full').first();
}

const THREE = ['Source', 'Unison', 'Noise'];
const STACKED = [['Source'], ['Unison'], ['Noise']];
const PAIR_BELOW = [['Source'], ['Unison', 'Noise']];
const ONE_LINE = [THREE];
const FM_ROW = ['Source', 'Modulation', 'Noise'];
const FM_STACKED = [['Source'], ['Modulation'], ['Noise']];
const FM_PAIR_BELOW = [['Source'], ['Modulation', 'Noise']];

type SwitchCase = {
    at: string;
    engine: 'Wavetable' | 'FM';
    container: Container;
    width: number;
    guess: number;
    columns: 1 | 2;
    groups: string[];
    lines: string[][];
};

function inspectorCase(
    at: string,
    width: number,
    columns: 1 | 2,
    lines: string[][],
    engine: 'Wavetable' | 'FM' = 'Wavetable'
): SwitchCase {
    return {
        at,
        engine,
        container: 'inspector',
        width,
        guess: width + BESIDE_INSPECTOR[columns],
        columns,
        groups: engine === 'FM' ? FM_ROW : THREE,
        lines,
    };
}

function editorCase(at: string, width: number, columns: 1 | 2, lines: string[][]): SwitchCase {
    return {
        at,
        engine: 'Wavetable',
        container: 'editor',
        width,
        guess: width + 16,
        columns,
        groups: THREE,
        lines,
    };
}

const SWITCH_CASES: SwitchCase[] = [
    inspectorCase('just under 24rem', 383, 1, STACKED),
    inspectorCase('at 24rem', 384, 1, PAIR_BELOW),
    inspectorCase('just under 29rem on FM', 463, 1, FM_STACKED, 'FM'),
    inspectorCase('at 29rem on FM', 464, 1, FM_PAIR_BELOW, 'FM'),
    inspectorCase('just under 40rem', 639, 1, PAIR_BELOW),
    inspectorCase('at 40rem', 640, 1, ONE_LINE),
    editorCase('just under the two columns', 895, 1, ONE_LINE),
    editorCase('as the two columns begin', 896, 2, PAIR_BELOW),
    inspectorCase('in the middle of the narrow two columns', 560, 2, PAIR_BELOW),
    inspectorCase('just under 40rem in two columns', 639, 2, PAIR_BELOW),
    inspectorCase('at 40rem in two columns', 640, 2, ONE_LINE),
    inspectorCase('on FM as the two columns begin', 481, 2, FM_PAIR_BELOW, 'FM'),
];

test.describe('Fermenter Source, Unison and Noise', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupWorkspace(page);
        await launch_new_project(page);
        await open_browser_instrument({ page, instrument: 'Fermenter' });
    });

    test('lays the three groups out to their places at 1200 by 656', async ({ page }) => {
        await openAt(page, 1200);
        await findGroups(page, GROUP_NAMES);
        const origin = await box(fermenter(page));
        const source = await box(group(page, 'Source'));
        const unison = await box(group(page, 'Unison'));
        const noise = await box(group(page, 'Noise'));
        const colours = await box(group(page, 'Noise colour'));

        within(source.left - origin.left, 16);
        within(unison.left - origin.left, 359);
        within(noise.left - origin.left, 626);
        within(noise.width, 158);
        within(noise.left + noise.width - origin.left, 784);
        within(unison.top, source.top);
        within(noise.top, source.top);

        await expect(grooves(page)).toHaveCount(2);
        for (const [index, centre] of [340, 607].entries()) {
            const groove = await box(grooves(page).nth(index));
            expect(groove.width).toBe(2);
            within(groove.left + groove.width / 2 - origin.left, centre);
        }

        // Group name on a 16px line, 11px, then the controls.
        for (const name of GROUP_NAMES) {
            const heading = await box(group(page, name).getByRole('heading'));
            within(heading.top, source.top);
            within(heading.height, 16);
            within(heading.left, (await box(group(page, name))).left);
        }
        const knobs = [
            { slider: 'Level', group: 'Source', column: 0, columns: 4, top: 27 },
            { slider: 'Coarse', group: 'Source', column: 1, columns: 4, top: 27 },
            { slider: 'Fine', group: 'Source', column: 2, columns: 4, top: 27 },
            { slider: 'Pulse width', group: 'Source', column: 3, columns: 4, top: 27 },
            { slider: 'Voices', group: 'Unison', column: 0, columns: 3, top: 27 },
            { slider: 'Detune', group: 'Unison', column: 1, columns: 3, top: 27 },
            { slider: 'Spread', group: 'Unison', column: 2, columns: 3, top: 27 },
            // Centred on the 74px slot, half a pixel lower than the others.
            { slider: 'Noise level', group: 'Noise', column: 0, columns: 1, top: 27.5 },
        ];
        for (const knob of knobs) {
            const circle = await box(dial(page, knob.slider));
            const holder = await box(group(page, knob.group));
            within(circle.width, 38);
            within(circle.top - source.top, knob.top);
            const width = knob.group === 'Noise' ? holder.width - 74 - 8 : holder.width;
            within(circle.left + circle.width / 2, holder.left + ((knob.column + 0.5) * width) / knob.columns);

            const printed = fermenter(page)
                .locator('[data-slot="device-knob"]')
                .filter({ has: page.getByRole('slider', { name: knob.slider, exact: true }) })
                .locator(':scope > span[aria-hidden="true"]');
            await expect(printed).toHaveCount(2);
            // The name 7px under the dial, the value 2px under the name's 13px line.
            within((await box(printed.nth(0))).top - circle.top, 45);
            within((await box(printed.nth(1))).top - (await box(printed.nth(0))).top, 15);
        }

        within(colours.width, 74);
        within(colours.height, 74);
        within(colours.top - source.top, 27);
        within(colours.left + colours.width, noise.left + noise.width);
        const keys = await group(page, 'Noise colour').getByRole('button').all();
        const keyBoxes = await Promise.all(keys.map((key) => box(key)));
        expect(keyBoxes).toHaveLength(3);
        for (const key of keyBoxes) {
            within(key.height, 22);
        }
        const centres = keyBoxes.map((key) => key.top + key.height / 2);
        for (const [index, centre] of centres.slice(1).entries()) {
            within(centre - (centres[index] ?? centre), 24);
        }
        await expectWhole(page, THREE);
    });

    test('keeps every name and value whole, and nothing over anything, in the narrowest window', async ({ page }) => {
        await openAt(page, 320);
        await findGroups(page, GROUP_NAMES);

        expect(await linesOf(page, THREE)).toEqual(STACKED);
        await expectWhole(page, THREE);
        const source = await box(group(page, 'Source'));
        for (const name of ['Unison', 'Noise']) {
            within((await box(group(page, name))).left, source.left);
        }
    });

    for (const width of [560, 1000]) {
        test(`keeps every group in one piece in a window ${width} wide`, async ({ page }) => {
            await openAt(page, width);
            await findGroups(page, GROUP_NAMES);

            expect(await linesOf(page, THREE)).toEqual(PAIR_BELOW);
            await expectWhole(page, THREE);
        });
    }

    for (const switchCase of SWITCH_CASES) {
        test(`sets out the row ${switchCase.at}`, async ({ page }) => {
            await openWhere(page, switchCase.container, switchCase.width, switchCase.guess);
            if (switchCase.engine === 'FM') {
                await chooseEngine(page, 'FM');
                // The new engine's controls can bring or take the scrollbar, so the width is read again.
                await openWhere(page, switchCase.container, switchCase.width, switchCase.guess);
            }
            await findGroups(page, switchCase.groups);

            await expectColumns(page, switchCase.columns);
            expect(await linesOf(page, switchCase.groups)).toEqual(switchCase.lines);
            await expectWhole(page, switchCase.groups);
        });
    }

    for (const { width, lines } of [
        { width: 1200, lines: [FM_ROW] },
        { width: 320, lines: FM_STACKED },
    ]) {
        test(`sets out FM's row without unison in a window ${width} wide`, async ({ page }) => {
            await openAt(page, width);
            await chooseEngine(page, 'FM');
            await findGroups(page, FM_ROW);
            await expect(group(page, 'Unison')).toHaveCount(0);

            expect(await linesOf(page, FM_ROW)).toEqual(lines);
            await expectWhole(page, FM_ROW);
            const noise = await box(group(page, 'Noise'));
            const ratio = await box(fermenter(page).getByRole('slider', { name: 'Operator 1 ratio', exact: true }));
            expect(ratio.top).toBeGreaterThanOrEqual(noise.top + noise.height);
            if (width === 1200) {
                const source = await box(group(page, 'Source'));
                const modulation = await box(group(page, 'Modulation'));
                within(modulation.left - (source.left + source.width), 38);
                within(noise.left - (modulation.left + modulation.width), 38);
            }
        });
    }

    test('tabs through Source, Unison and Noise in the order they are drawn', async ({ page }) => {
        await openAt(page, 1200);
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

    test('keeps the chosen noise colour, the grooves and a dimmed Width under forced colours', async ({ page }) => {
        await page.emulateMedia({ forcedColors: 'active' });
        await openAt(page, 1200);
        await findGroups(page, GROUP_NAMES);
        const colour = (name: string) => group(page, 'Noise colour').getByRole('button', { name, exact: true });
        const foot = (name: string) =>
            colour(name).evaluate((element) => {
                const style = getComputedStyle(element, '::after');
                return style.content === 'none' ? 'none' : style.height;
            });
        await colour('Pink').click();
        await expect(colour('Pink')).toHaveAttribute('aria-pressed', 'true');
        await page.mouse.move(0, 0);

        await expect.poll(() => foot('Pink')).toBe('3px');
        expect(await foot('Brown')).toBe('none');
        await expect(grooves(page)).toHaveCount(2);
        for (const groove of await grooves(page).all()) {
            const paint = await groove.evaluate((element) => getComputedStyle(element).backgroundColor);
            expect(paint).not.toBe('rgba(0, 0, 0, 0)');
        }
        // Width is dimmed on the Wavetable engine; its dial must still be there to see and to set.
        await expect(dial(page, 'Level')).toHaveCSS('opacity', '1');
        await expect(dial(page, 'Pulse width')).toHaveCSS('opacity', '0.45');
        // Forced colours drop the value ring's gradient, so the cap's edge and the pointer are what paint.
        const cap = dial(page, 'Pulse width').locator('.daw-knob-cap');
        await expect(cap).toHaveCSS('border-top-style', 'solid');
        await expect(cap).toHaveCSS('border-top-width', '1px');
        await expect(dial(page, 'Pulse width').locator('.bg-cap-pointer')).not.toHaveCSS(
            'background-color',
            'rgba(0, 0, 0, 0)'
        );
        await expect(dial(page, 'Pulse width')).toBeVisible();
        within((await box(dial(page, 'Pulse width'))).width, 38);
    });

    test('dims Width with its reason, and lets it be set, until the Analog square plays alone', async ({ page }) => {
        await openAt(page, 1200);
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

    test('shows a whole voice count for the fraction a scene morph stores, and steps from it', async ({ page }) => {
        await openAt(page, 1200);
        const dialog = fermenter(page);
        await dialog.getByRole('tab', { name: 'Scene Morph', exact: true }).click();
        // The corners hold 1, 8, 6 and 1 voices. Three fifths across and a quarter down the pad stores about 4.65.
        const morphPad = dialog.getByRole('group', { name: 'Scene morph', exact: true });
        const size = await box(morphPad);
        await morphPad.click({ position: { x: size.width * 0.6, y: size.height * 0.25 } });
        await dialog.getByRole('tab', { name: 'Oscillator', exact: true }).click();
        const voices = dialog.getByRole('slider', { name: 'Voices', exact: true });

        await expect.poll(async () => Number(await voices.getAttribute('aria-valuenow'))).toBeGreaterThan(1);
        await expect(voices).toHaveAttribute('aria-valuenow', '4');
        await expect(group(page, 'Unison').getByText('4', { exact: true })).toBeVisible();

        // No control prints the stored count, so a saved preset is read for it.
        await dialog.getByRole('button', { name: 'Open save preset dialog', exact: true }).click();
        const presetName = dialog.getByRole('textbox', { name: 'Preset name', exact: true });
        await presetName.fill('Morphed');
        await presetName.press('Enter');
        const storedVoices = () =>
            page.evaluate(() => {
                const saved: Array<{ name: string; patch: { unisonVoices: number } }> = JSON.parse(
                    localStorage.getItem('fermenter-user-patches') ?? '[]'
                );
                return saved.find((entry) => entry.name === 'Morphed')?.patch.unisonVoices;
            });
        await expect.poll(storedVoices).toBeGreaterThan(4.5);
        expect(await storedVoices()).toBeLessThan(4.8);

        await voices.focus();
        await page.keyboard.press('ArrowRight');
        await expect(voices).toHaveAttribute('aria-valuenow', '5');
    });
});
