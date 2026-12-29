import { type Frame, type FrameLocator, type Locator, type Page } from '@playwright/test';
import { stringify as superjsonStringify } from 'superjson';

import { expect, test } from './e2eTest';
import { LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS } from './e2eUtils';

const OUTER_VIEWPORT = { width: 1150, height: 1264 };
const MODIFIER = process.platform === 'darwin' ? 'Meta' : 'Control';
const CARD_LABELS = ['Engine', 'UI CPU', 'JS MEM', 'AI Model', 'Sample rate', 'Output latency'] as const;
/** The footer widths under which a readout leaves the bar. The output level in dB never leaves the screen. */
const READOUT_FLOORS = { latency: 900, rate: 830, meterDrawing: 770 } as const;
/** From this window width the output meter is in the transport bar and the footer has no output. */
const TRANSPORT_METER_MIN_WIDTH = 1328;
/** From this footer width up, everything in the bar fits one line. */
const ONE_LINE_WIDTH = 683;
const LINE_HEIGHT = 16;
/** The output meter's drawn width. */
const METER_WIDTH = 72;

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type StatusGeometry = {
    footer: Rect | null;
    /** The inner row that carries the text lines; the plate border sits outside it. */
    row: Rect;
    /** The plate frame's drawn border, outside the 16px text line. */
    plateBorder: { top: number; right: number; bottom: number; left: number };
    windowWidth: number;
    /** The transport meter's dB figure is on screen, inside the window. */
    transportLevel: boolean;
    shown: { latency: boolean; rate: boolean; meterDrawing: boolean; level: boolean };
    controls: Array<{ name: string; rect: Rect }>;
    /** Elements holding more than their box shows, spoken-only text aside. */
    cutOff: string[];
    /** The drawn width of the meter after "Output", or 0 where it is not drawn. */
    meterWidth: number;
    /** Where words start and end, against the insets the bar keeps for them. */
    placement: {
        insetLeft: number;
        insetRight: number;
        /** The start of the first item's words, one for each line. */
        lineStarts: number[];
        collaborationEnd: number;
        /** The spacer's margin plus the gap before it, which cancel; `null` without a spacer. */
        spacerBeyondGap: number | null;
    };
};

function requireValue<Value>(value: Value | null | undefined, label: string): Value {
    if (value === null || value === undefined) {
        throw new Error(`${label} is unavailable`);
    }
    return value;
}

async function findApplicationFrame(page: Page): Promise<Frame> {
    await expect(page.locator('iframe[title="Sourdaw"]')).toHaveCount(1);
    const frame = page.frames().find((candidate) => candidate.parentFrame() === page.mainFrame());
    if (frame === undefined) {
        throw new Error('The browser display-scale host did not create an application frame');
    }
    return frame;
}

function statusFooter(app: FrameLocator): Locator {
    return app.getByRole('contentinfo', { name: 'Application status' });
}

/** Looked for in the footer alone, as keys elsewhere in the app also start with "Audio". */
function audioKey(app: FrameLocator): Locator {
    return statusFooter(app).getByRole('button', { name: /^Audio / });
}

async function openPreferences(app: FrameLocator, frame: Frame): Promise<void> {
    const compactTransport = await frame.evaluate(() => window.innerWidth <= 1199);
    if (compactTransport) {
        await app.getByRole('button', { name: 'View and panel controls' }).click();
        await app.getByRole('button', { name: 'Preferences', exact: true }).click();
        return;
    }
    await app.getByRole('button', { name: 'Open Preferences' }).click();
}

async function setDisplayScale(app: FrameLocator, frame: Frame, scale: number): Promise<void> {
    await openPreferences(app, frame);
    const dialog = app.getByRole('dialog').filter({ hasText: /Preferences/i });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Appearance', exact: true }).click();

    const slider = dialog.getByRole('slider', { name: 'UI Scale' });
    await slider.press('Home');
    for (let step = 0; step < Math.round((scale - 0.5) / 0.05); step += 1) {
        await slider.press('ArrowRight');
    }
    await expect(slider).toHaveAttribute('aria-valuenow', String(scale * 100));
    await expect.poll(() => frame.evaluate(() => window.innerWidth)).toBe(Math.round(OUTER_VIEWPORT.width / scale));
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
    // A key press does not wait, as a click does, for the closing dialog to get out of the way, and the dialog
    // still moves focus as it goes. Focus return runs after Radix unmounts the content and tries, in order, the
    // Preferences opener, the trigger of the popover that held it, then the workspace focus landmark. Slider
    // Home visits 0.5 scale first, which switches the transport to its wide layout and unmounts that captured
    // trigger; returning to 1, 1.25 or 2 mounts a new one, so the opener and trigger are both detached and the
    // landmark receives focus. Wait for that restore before the next keyboard action.
    await expect(dialog).toHaveCount(0);
    await expect(app.locator('[data-focus-landmark]')).toBeFocused();
}

async function runPaletteCommand(page: Page, app: FrameLocator, label: string): Promise<void> {
    await page.keyboard.press(`${MODIFIER}+k`);
    const palette = app.getByRole('dialog', { name: /Command Palette/i });
    await expect(palette).toBeVisible();
    const input = palette.getByPlaceholder('Type a command...', { exact: true });
    await input.fill(label);
    await palette.getByRole('option', { name: new RegExp(`^${label}`) }).click();
    await expect(palette).toHaveCount(0);
}

async function statusGeometry(frame: Frame): Promise<StatusGeometry> {
    return frame.evaluate((lineHeight) => {
        const copy = (rect: DOMRect): Rect => ({
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
        });
        const visible = (element: Element): boolean => {
            const style = window.getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        };
        const footer = document.querySelector<HTMLElement>('footer[aria-label="Application status"]');
        const shown = (selector: string): boolean => {
            const element = footer?.querySelector(selector);
            return element !== null && element !== undefined && visible(element);
        };
        const meterLabel = Array.from(footer?.querySelectorAll('span') ?? []).find(
            (element) => element.children.length === 0 && element.textContent.trim() === 'Output'
        );
        const transportLevel = document.querySelector(
            '[aria-label="Output peak level"] > div:first-child > span:last-child'
        );
        // The level stands for the whole Output group, so that its label and meter are checked with the figure.
        const box = (element: HTMLElement): Element =>
            element.dataset.testid === 'status-level' ? (element.parentElement ?? element) : element;
        const controls = Array.from(
            footer?.querySelectorAll<HTMLElement>(
                'button, [data-testid^="status-"], [aria-label^="Monitoring:"], [aria-label*="CV/Gate"]'
            ) ?? []
        )
            .filter(visible)
            .map((element) => ({
                name: element.getAttribute('aria-label') ?? element.textContent.trim(),
                rect: copy(box(element).getBoundingClientRect()),
            }));
        const drawn = Array.from(footer ? [footer, ...footer.querySelectorAll<HTMLElement>('*')] : []).filter(
            (element) => !element.closest('.sr-only') && element.clientWidth > 0
        );
        const overflowing = drawn.filter((element) => element.scrollWidth > element.clientWidth);
        const cutOff = overflowing.map((element) => element.getAttribute('aria-label') ?? element.textContent.trim());
        const meter = meterLabel?.nextElementSibling;
        const row = footer?.firstElementChild;
        const collaboration = footer?.querySelector('[data-testid="toggle-collaboration"]');
        if (!row || !collaboration) {
            throw new Error('The status bar row or its collaboration key is unavailable');
        }
        const pixels = (element: Element, property: string): number =>
            Number.parseFloat(window.getComputedStyle(element).getPropertyValue(property));
        // A key pads its words and reaches out by as much, so words are compared and not boxes.
        const wordsStart = (element: Element): number =>
            element.getBoundingClientRect().left + pixels(element, 'padding-left');
        const rowRect = row.getBoundingClientRect();
        const lines = new Map<number, number>();
        for (const item of Array.from(row.children)) {
            if (!visible(item) || item.classList.contains('sr-only')) {
                continue;
            }
            const rect = item.getBoundingClientRect();
            const line = Math.floor((rect.top + rect.height / 2 - rowRect.top) / lineHeight);
            lines.set(line, Math.min(lines.get(line) ?? Number.POSITIVE_INFINITY, wordsStart(item)));
        }
        const spacer = Array.from(row.children).find(
            (child) => child.childElementCount === 0 && child.textContent === '' && pixels(child, 'flex-grow') === 1
        );
        return {
            cutOff,
            meterWidth: meter && visible(meter) ? meter.getBoundingClientRect().width : 0,
            placement: {
                insetLeft: rowRect.left + pixels(row, 'padding-left'),
                insetRight: rowRect.right - pixels(row, 'padding-right'),
                lineStarts: Array.from(lines.values()),
                collaborationEnd: collaboration.getBoundingClientRect().right - pixels(collaboration, 'padding-right'),
                spacerBeyondGap: spacer ? pixels(spacer, 'margin-left') + pixels(row, 'column-gap') : null,
            },
            row: copy(rowRect),
            plateBorder: {
                top: pixels(footer, 'border-top-width'),
                right: pixels(footer, 'border-right-width'),
                bottom: pixels(footer, 'border-bottom-width'),
                left: pixels(footer, 'border-left-width'),
            },
            footer: copy(footer.getBoundingClientRect()),
            windowWidth: window.innerWidth,
            transportLevel:
                transportLevel !== null &&
                visible(transportLevel) &&
                transportLevel.getBoundingClientRect().right <= window.innerWidth,
            shown: {
                latency: shown('[data-testid="status-latency"]'),
                rate: shown('[data-testid="status-sample-rate"]'),
                meterDrawing: meterLabel !== undefined && visible(meterLabel),
                level: shown('[data-testid="status-level"]'),
            },
            controls,
        };
    }, LINE_HEIGHT);
}

/**
 * How wide `words` are when a readout says them, against its box and against the least width kept for it. A
 * readout that only has a least width grows with longer words, so its box cannot show that they did not fit.
 */
async function readoutFit(
    frame: Frame,
    testId: string,
    words: string
): Promise<{ text: number; box: number; keptWidth: number }> {
    return frame.evaluate(
        ({ testId, words }) => {
            const readout = document.querySelector<HTMLElement>(
                `footer[aria-label="Application status"] [data-testid="${testId}"]`
            );
            if (!readout) {
                throw new Error(`The "${testId}" readout is unavailable`);
            }
            // Shown, written and put back in one task, so that no frame of the meter comes between.
            const written = readout.firstChild ?? readout.appendChild(document.createTextNode(''));
            const before = written.nodeValue;
            const { hidden } = readout;
            readout.hidden = false;
            written.nodeValue = words;
            const range = document.createRange();
            range.selectNodeContents(readout);
            const fit = {
                text: range.getBoundingClientRect().width,
                box: readout.getBoundingClientRect().width,
                keptWidth: Number.parseFloat(window.getComputedStyle(readout).minWidth),
            };
            written.nodeValue = before;
            readout.hidden = hidden;
            return fit;
        },
        { testId, words }
    );
}

function intersects(first: Rect, second: Rect): boolean {
    return (
        first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top
    );
}

function isContained(inner: Rect, outer: Rect): boolean {
    return (
        inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom
    );
}

/** The meter is drawn whole where the bar draws one, and each line starts at the left inset while one line ends at the right one. */
function expectPlacement(geometry: StatusGeometry): void {
    const footer = requireValue(geometry.footer, 'status footer');
    const { insetLeft, insetRight, lineStarts, collaborationEnd, spacerBeyondGap } = geometry.placement;

    // The sheet's border frames the content rows; the text line keeps its own 16px height.
    expect(footer.height, 'plate frame height').toBeCloseTo(
        geometry.row.height + geometry.plateBorder.top + geometry.plateBorder.bottom,
        0
    );
    expect(footer.width, 'plate frame width').toBeCloseTo(
        geometry.row.width + geometry.plateBorder.left + geometry.plateBorder.right,
        0
    );
    const drawn = geometry.windowWidth < TRANSPORT_METER_MIN_WIDTH && footer.width >= READOUT_FLOORS.meterDrawing;
    expect(geometry.meterWidth, 'drawn meter').toBeCloseTo(drawn ? METER_WIDTH : 0, 0);
    // The spacer would otherwise start a line by itself and push that line's words off the left inset.
    expect(spacerBeyondGap, 'spacer cancels the gap before it').toBe(0);
    expect(lineStarts).toHaveLength(Math.round(geometry.row.height / LINE_HEIGHT));
    for (const start of lineStarts) {
        expect(start, 'line starts at the left inset').toBeCloseTo(insetLeft, 0);
    }
    if (Math.round(geometry.row.height) === LINE_HEIGHT) {
        expect(collaborationEnd, 'last words end at the right inset').toBeCloseTo(insetRight, 0);
    }
}

function expectStatusLayout(geometry: StatusGeometry): void {
    const footer = requireValue(geometry.footer, 'status footer');
    if (footer.width >= ONE_LINE_WIDTH) {
        expect(geometry.row.height, 'one text line').toBeCloseTo(LINE_HEIGHT, 0);
    } else {
        expect(Math.round(geometry.row.height) % LINE_HEIGHT, 'whole lines').toBe(0);
    }
    const inTransport = geometry.windowWidth >= TRANSPORT_METER_MIN_WIDTH;
    expect(geometry.shown).toEqual({
        latency: footer.width >= READOUT_FLOORS.latency,
        rate: footer.width >= READOUT_FLOORS.rate,
        meterDrawing: !inTransport && footer.width >= READOUT_FLOORS.meterDrawing,
        level: !inTransport,
    });
    expect(geometry.transportLevel, 'transport meter level').toBe(inTransport);
    expect(geometry.cutOff, 'status cut off').toEqual([]);
    expectPlacement(geometry);

    const names = geometry.controls.map((control) => control.name);
    for (const essential of [/^Audio /, /MIDI/, /Toggle collaboration panel$/]) {
        expect(
            names.some((name) => essential.test(name)),
            `${essential.source} stays`
        ).toBe(true);
    }
    expect(names).toContain('Monitoring: Mono active');
    expect(names).toContain('1 CV/Gate output configured');

    for (const control of geometry.controls) {
        expect(isContained(control.rect, footer), `${control.name} containment`).toBe(true);
    }
    const intersections = geometry.controls.flatMap((control, index) =>
        geometry.controls
            .slice(index + 1)
            .flatMap((candidate) =>
                intersects(control.rect, candidate.rect) ? [`${control.name} / ${candidate.name}`] : []
            )
    );
    expect(intersections, 'status intersections').toEqual([]);
}

async function openScaledApplication(page: Page): Promise<{ frame: Frame; app: FrameLocator }> {
    await page.setViewportSize(OUTER_VIEWPORT);
    const alphaDismissed = superjsonStringify(true);
    await page.addInitScript((dismissed) => {
        if (window.parent !== window) {
            return;
        }
        window.localStorage.clear();
        window.localStorage.setItem('wd:onboarding-completed', '1');
        window.localStorage.setItem('sourdaw-alpha-notice-dismissed', dismissed);
        window.localStorage.setItem('wd:first-load-hint-shown', '1');
    }, alphaDismissed);

    await page.goto('/');
    const frame = await findApplicationFrame(page);
    const app = page.frameLocator('iframe[title="Sourdaw"]');
    await expect(app.getByLabel('Sourdaw — start a project')).toBeVisible({
        timeout: LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS,
    });
    await app.locator('#launch-new-project').click();
    await expect(app.getByRole('group', { name: 'Playback controls' })).toBeVisible({ timeout: 30_000 });
    return { frame, app };
}

for (const scale of [0.5, 1, 1.25, 2]) {
    test(`status footer keeps essential status and the audio card at ${scale} UI scale`, async ({ page }, testInfo) => {
        test.setTimeout(240_000);
        const evidence: Record<string, unknown> = { outerViewport: OUTER_VIEWPORT, scale };

        try {
            const { frame, app } = await openScaledApplication(page);
            await setDisplayScale(app, frame, scale);
            await runPaletteCommand(page, app, 'Toggle Mono Monitoring');
            await runPaletteCommand(page, app, 'Add CV Pitch Output');

            const geometry = await statusGeometry(frame);
            evidence.geometry = geometry;
            expectStatusLayout(geometry);

            if (geometry.shown.level) {
                const levelFit = await readoutFit(frame, 'status-level', '−897.1 dB');
                evidence.levelFit = levelFit;
                expect(levelFit.text, 'widest level fits its box').toBeLessThanOrEqual(levelFit.box);
            }

            const cpuAlertFit = await readoutFit(frame, 'status-cpu-alert', 'UI CPU 100%');
            evidence.cpuAlertFit = cpuAlertFit;
            expect(cpuAlertFit.text, 'fullest CPU warning fits').toBeLessThanOrEqual(cpuAlertFit.keptWidth);

            if (geometry.shown.latency) {
                for (const words of ['21.3 ms', '99.9 ms']) {
                    const latencyFit = await readoutFit(frame, 'status-latency', words);
                    evidence[`latencyFit ${words}`] = latencyFit;
                    expect(latencyFit.text, `${words} fits`).toBeLessThanOrEqual(latencyFit.keptWidth);
                }
            }

            const key = audioKey(app);
            await key.press('Enter');
            const card = app.getByRole('dialog', { name: 'Audio status' });
            await expect(card).toBeVisible();
            for (const label of CARD_LABELS) {
                await expect(card.getByText(label, { exact: true })).toBeVisible();
            }
            await expect(card.getByRole('button', { name: 'Third-party licenses' })).toBeVisible();
            await expect(card.getByRole('button', { name: 'Toggle undo history panel' })).toBeVisible();
            for (const name of ['Source', 'Discussions', 'Report a bug']) {
                await expect(card.getByRole('link', { name })).toBeVisible();
            }
            const memoryReadout = card.getByText('JS MEM', { exact: true }).locator('..').getByText(/ MB$/);
            await expect.poll(async () => memoryReadout.innerText()).not.toBe('0 MB');

            await page.keyboard.press('Escape');
            await expect(card).toHaveCount(0);
            await expect(key).toBeFocused();

            await key.press('Enter');
            await expect(card).toBeVisible();
            const reopenedMemoryReadout = card.getByText('JS MEM', { exact: true }).locator('..').getByText(/ MB$/);
            await expect.poll(async () => reopenedMemoryReadout.innerText()).not.toBe('0 MB');

            await page.keyboard.press('Escape');
            await expect(card).toHaveCount(0);
            await expect(key).toBeFocused();
        } finally {
            await testInfo.attach('status-footer-geometry', {
                body: Buffer.from(JSON.stringify(evidence, null, 2)),
                contentType: 'application/json',
            });
        }
    });
}

/** A footer width inside each band between the floors, where only the readouts under their floor have left. */
const BAND_WIDTHS = [865, 800, 725] as const;

test('keeps the level and the keys as latency, rate and the drawn meter leave a narrowing footer', async ({ page }) => {
    test.setTimeout(240_000);
    const { frame, app } = await openScaledApplication(page);
    await runPaletteCommand(page, app, 'Toggle Mono Monitoring');
    await runPaletteCommand(page, app, 'Add CV Pitch Output');

    for (const width of BAND_WIDTHS) {
        await page.setViewportSize({ width, height: OUTER_VIEWPORT.height });
        await expect.poll(() => frame.evaluate(() => window.innerWidth)).toBe(width);
        const geometry = await statusGeometry(frame);
        // The window less the shell's 6px margin on each side.
        expect(requireValue(geometry.footer, 'status footer').width).toBeCloseTo(width - 12, 0);
        expectStatusLayout(geometry);
    }
});

/** Footer widths too narrow for one line. */
const WRAPPING_WIDTHS = [256, 320, 341, 410, 512] as const;

test('wraps a narrow footer onto whole lines, with nothing cut off and the card above it', async ({ page }) => {
    test.setTimeout(240_000);
    const { frame, app } = await openScaledApplication(page);
    await runPaletteCommand(page, app, 'Toggle Mono Monitoring');
    await runPaletteCommand(page, app, 'Add CV Pitch Output');

    for (const width of WRAPPING_WIDTHS) {
        await page.setViewportSize({ width, height: OUTER_VIEWPORT.height });
        await expect.poll(() => frame.evaluate(() => window.innerWidth)).toBe(width);
        const geometry = await statusGeometry(frame);
        expectStatusLayout(geometry);

        await audioKey(app).click();
        const card = app.getByRole('dialog', { name: 'Audio status' });
        await expect(card).toBeVisible();
        const footerBox = requireValue(await statusFooter(app).boundingBox(), 'footer box');
        // Polled, as the card settles into its place after it opens.
        await expect
            .poll(async () => {
                const cardBox = requireValue(await card.boundingBox(), 'card box');
                return cardBox.y + cardBox.height;
            })
            .toBeLessThanOrEqual(footerBox.y);
        await page.keyboard.press('Escape');
        await expect(card).toHaveCount(0);
    }
});

test('keeps an idle footer on one line from the width that holds it', async ({ page }) => {
    test.setTimeout(240_000);
    const { frame, app } = await openScaledApplication(page);

    for (const width of [ONE_LINE_WIDTH, 800, OUTER_VIEWPORT.width]) {
        await page.setViewportSize({ width, height: OUTER_VIEWPORT.height });
        await expect.poll(() => frame.evaluate(() => window.innerWidth)).toBe(width);
        const geometry = await statusGeometry(frame);
        const footer = requireValue(geometry.footer, 'status footer');
        expect(geometry.row.height, 'idle text line').toBeCloseTo(LINE_HEIGHT, 0);
        expect(footer.height, 'idle plate frame').toBeCloseTo(
            LINE_HEIGHT + geometry.plateBorder.top + geometry.plateBorder.bottom,
            0
        );
        expect(footer.width, 'idle footer width').toBeCloseTo(width - 12, 0);
        expect(geometry.cutOff, 'status cut off').toEqual([]);
        expectPlacement(geometry);
    }
    await expect(statusFooter(app)).toBeVisible();
});

test('leaves focus on the status bar after a mouse user closes the audio card', async ({ page }) => {
    test.setTimeout(240_000);
    const { app } = await openScaledApplication(page);

    const key = audioKey(app);
    await key.click();
    const card = app.getByRole('dialog', { name: 'Audio status' });
    await expect.poll(() => card.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    await expect(statusFooter(app)).toBeFocused();

    // Tab goes on from the footer to its first control, not to the top of the page.
    await page.keyboard.press('Tab');
    await expect(key).toBeFocused();
});

test('keeps the audio card and its focus through a footer width change at 2 UI scale', async ({ page }) => {
    test.setTimeout(240_000);
    const { frame, app } = await openScaledApplication(page);
    await setDisplayScale(app, frame, 2);

    const key = audioKey(app);
    await key.press('Enter');
    const card = app.getByRole('dialog', { name: 'Audio status' });
    const source = card.getByRole('link', { name: 'Source' });
    // The card takes focus as it opens, and Source is a few stops further on.
    await expect.poll(() => card.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    for (let stop = 0; stop < 10; stop += 1) {
        if (await source.evaluate((element) => element === document.activeElement)) {
            break;
        }
        await page.keyboard.press('Tab');
    }
    await expect(source).toBeFocused();

    await page.setViewportSize({ width: 2400, height: OUTER_VIEWPORT.height });
    await expect.poll(() => frame.evaluate(() => window.innerWidth)).toBe(1200);
    await expect(card).toBeVisible();
    await expect(source).toBeFocused();

    await page.setViewportSize(OUTER_VIEWPORT);
    await expect.poll(() => frame.evaluate(() => window.innerWidth)).toBe(575);
    await expect(source).toBeFocused();

    await source.press('Escape');
    await expect(card).toHaveCount(0);
    await expect(key).toBeFocused();
});
