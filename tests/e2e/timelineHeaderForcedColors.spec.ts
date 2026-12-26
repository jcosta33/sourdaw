import { type Locator, type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { add_midi_track, launch_new_project, setupWorkspace } from './e2eUtils';

/** One of everything the timeline header draws, with the chord track on so that the tracks follow it. */
async function fillHeader(page: Page): Promise<void> {
    await page.evaluate(async () => {
        const { executeAppAction }: typeof import('../../src/modules/Command/useCases') =
            await import('/src/modules/Command/useCases/index.ts');
        const { adjustmentLayerStore }: typeof import('../../src/modules/Arrangement/stores') =
            await import('/src/modules/Arrangement/stores/index.ts');

        await executeAppAction({ type: 'addSection', payload: { startBeat: 0, endBeat: 16, name: 'Verse' } });
        await executeAppAction({ type: 'addMarker', payload: { beat: 8, name: 'Drop' } });
        await executeAppAction({ type: 'toggleChordTrack', payload: { enabled: true } });
        await executeAppAction({
            type: 'addChordEvent',
            payload: { beat: 0, root: 0, quality: 'major', duration: 4 },
        });
        await executeAppAction({
            type: 'createAdjustmentLayer',
            payload: { name: 'Volume Layer', effectType: 'volume' },
        });

        const layerId = adjustmentLayerStore.value?.layers[0]?.id;
        if (!layerId) {
            throw new Error('No layer to add a region to');
        }
        await executeAppAction({
            type: 'addAdjustmentRegion',
            payload: { layerId, startBeat: 4, endBeat: 12, blend: 1 },
        });
    });
}

/**
 * The outlines of the element, of its ::before and ::after, and of its descendants, any of which may draw
 * the focus sign.
 */
async function readOutlines(target: Locator) {
    return target.evaluate((element) => {
        const read = (drawer: string, node: Element, pseudo?: string) => {
            const style = getComputedStyle(node, pseudo);
            return {
                drawer,
                style: style.outlineStyle,
                width: Number.parseFloat(style.outlineWidth),
                color: style.outlineColor,
                isDrawn: style.display !== 'none' && (!pseudo || style.content !== 'none'),
            };
        };
        return [
            read('itself', element),
            read('::before', element, '::before'),
            read('::after', element, '::after'),
            ...Array.from(element.querySelectorAll('*'), (child, index) =>
                read(`descendant ${String(index)} <${child.tagName.toLowerCase()}>`, child)
            ),
        ];
    });
}

/** A computed colour with no alpha: the fourth part of rgba(), or the part after a slash. */
const isTransparent = (color: string) =>
    color === 'transparent' || /^rgba\((?:[^,]+,){3}\s*0\)$/.test(color) || /\/\s*0\)$/.test(color);

/** The drawn outlines of a focus sign's size among what `readOutlines` found. */
const focusSizedOutlines = (outlines: Awaited<ReturnType<typeof readOutlines>>) =>
    outlines.filter(
        (outline) => outline.isDrawn && outline.style !== 'none' && outline.width >= 2 && !isTransparent(outline.color)
    );

/** The least opacity of the element and of everything it stands in, so of what it draws. */
async function readLeastOpacity(target: Locator) {
    return target.evaluate((element) => {
        let least = 1;
        for (let node: Element | null = element; node; node = node.parentElement) {
            least = Math.min(least, Number.parseFloat(getComputedStyle(node).opacity));
        }
        return least;
    });
}

const markerFlag = (page: Page) => page.getByLabel('Timeline markers').getByRole('button').first();

async function focusByKey(page: Page, target: Locator): Promise<void> {
    await page.keyboard.press('Shift');
    await target.focus();
    await expect(target).toBeFocused();
}

test.describe('Timeline header under forced colours', () => {
    test.beforeEach(async ({ page }) => {
        await page.emulateMedia({ forcedColors: 'active' });
        await setupWorkspace(page);
        await launch_new_project(page);
        await add_midi_track(page);
        await fillHeader(page);
    });

    test('the dot that says the tracks follow the chords stands out from the page at rest', async ({ page }) => {
        // The dot stands beside the lane, in the box that holds both.
        const chordRow = page.getByRole('region', { name: 'Chord track' }).locator('..');
        const dot = chordRow.locator('span.rounded-full[aria-hidden="true"]');
        await expect(dot).toBeVisible();
        await expect(dot).toHaveCSS('opacity', '1');

        // Forced colours repaint an authored fill in the page colour, which is opaque but cannot be seen.
        const { background, canvas } = await dot.evaluate((element) => {
            const probe = document.createElement('span');
            probe.style.backgroundColor = 'Canvas';
            document.body.append(probe);
            const canvasColor = getComputedStyle(probe).backgroundColor;
            probe.remove();
            return { background: getComputedStyle(element).backgroundColor, canvas: canvasColor };
        });

        expect(isTransparent(background), `dot background is ${background}`).toBe(false);
        expect(background, 'dot background against the page colour').not.toBe(canvas);
    });

    test('each header item focused by key draws an outline at least 2px wide', async ({ page }) => {
        const layerRow = page.getByRole('row', { name: 'Volume Layer adjustment layer' });
        const overview = page.getByTestId('timeline-minimap');
        /** A name, what takes the focus, and the element that draws the sign where it is another one. */
        const items: [string, Locator, Locator?][] = [
            ['section button', page.getByRole('region', { name: 'Arrangement sections' }).getByRole('button').first()],
            ['marker flag button', markerFlag(page)],
            ['chord button', page.getByRole('button', { name: /chord at beat 0$/ })],
            ['region button', page.getByRole('button', { name: /^Adjustment region/ })],
            ['region start grip', layerRow.getByRole('separator', { name: 'Region start' })],
            ['layer row', layerRow],
            ['overview slider', overview, overview.getByTestId('timeline-minimap-focus-outline')],
        ];

        for (const [name, target, sign = target] of items) {
            // Read with nothing focused, so that the sign is known to come with the focus.
            await page.evaluate(() => {
                if (document.activeElement instanceof HTMLElement) {
                    document.activeElement.blur();
                }
            });
            const atRest = focusSizedOutlines(await readOutlines(sign));
            expect.soft(atRest, `${name} draws a focus-sized outline at rest`).toEqual([]);

            await focusByKey(page, target);
            expect.soft(await target.evaluate((element) => element.matches(':focus-visible')), name).toBe(true);

            const outlines = await readOutlines(sign);
            const measured = JSON.stringify(outlines.filter((outline) => outline.isDrawn).slice(0, 6));
            expect
                .soft(focusSizedOutlines(outlines).length, `${name} draws no focus outline: ${measured}`)
                .toBeGreaterThan(0);
            await expect.poll(() => readLeastOpacity(sign), `${name} is drawn faded out`).toBeGreaterThan(0);
        }
    });

    test('the focused marker flag draws its outline inside its box and the ruler', async ({ page }) => {
        const flag = markerFlag(page);
        await focusByKey(page, flag);

        const drawn = await flag.evaluate((button) => {
            const style = getComputedStyle(button);
            const offset = Number.parseFloat(style.outlineOffset);
            const width = Number.parseFloat(style.outlineWidth);
            const reach = offset + width;
            const box = button.getBoundingClientRect();
            const ruler = button.closest('[aria-label="Timeline markers"]')?.getBoundingClientRect();
            if (!ruler) {
                throw new Error('The flag is not in the ruler');
            }
            return {
                outline: `${style.outlineStyle} ${String(width)}px at offset ${String(offset)}px`,
                style: style.outlineStyle,
                color: style.outlineColor,
                pastButton: reach,
                pastRuler: Math.max(
                    ruler.top - (box.top - reach),
                    ruler.left - (box.left - reach),
                    box.bottom + reach - ruler.bottom,
                    box.right + reach - ruler.right
                ),
            };
        });

        expect(drawn.style).not.toBe('none');
        expect(isTransparent(drawn.color), `outline colour is ${drawn.color}`).toBe(false);
        expect.soft(drawn.pastButton, `pixels past the button, ${drawn.outline}`).toBeLessThanOrEqual(0);
        expect.soft(drawn.pastRuler, `pixels past the ruler, ${drawn.outline}`).toBeLessThanOrEqual(0);
    });

    test('without forced colours the focused marker flag draws its ring inset', async ({ page }) => {
        await page.emulateMedia({ forcedColors: 'none' });
        const flag = markerFlag(page);
        await focusByKey(page, flag);

        const { shadow, outlineStyle } = await flag.evaluate((button) => {
            const style = getComputedStyle(button);
            return { shadow: style.boxShadow, outlineStyle: style.outlineStyle };
        });
        // The shadows that paint: those with a size and a colour that is not transparent.
        const painted = shadow.split(/,(?![^(]*\))/).filter((layer) => {
            const color = /[a-z]+\([^)]*\)/.exec(layer)?.[0] ?? '';
            return /\s[1-9][\d.]*px/.test(layer) && !isTransparent(color);
        });

        expect(outlineStyle).toBe('none');
        expect(painted.length, shadow).toBeGreaterThan(0);
        expect(
            painted.every((layer) => layer.includes('inset')),
            shadow
        ).toBe(true);
    });
});
