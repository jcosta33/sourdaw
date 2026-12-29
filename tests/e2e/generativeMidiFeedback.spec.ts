import { expect, test } from './e2eTest';
import {
    add_midi_track,
    choose_view_entry,
    launch_new_project,
    PREFERENCES_STORAGE_KEY,
    setupWorkspace,
} from './e2eUtils';

import type { Locator, Page } from '@playwright/test';

const VIEWPORT = { width: 1680, height: 1020 };
const NO_BACKEND_NOTICE =
    'No AI backend is configured — using a built-in pattern instead. Configure a hosted provider in the desktop app or use Chrome with WebGPU.';

// This probe needs the button's painted surface, not its glyphs: transparent
// text fill removes just the label and the hidden icon leaves the background
// under the label unchanged. The screenshot still contains any gradient,
// border, or ancestor opacity the computed style alone cannot compose.
const HIDE_GLYPH_PAINT = `[data-contrast-probe] { -webkit-text-fill-color: transparent !important; } [data-contrast-probe] svg { visibility: hidden !important; }`;

type Rgba = { red: number; green: number; blue: number; alpha: number };

function parseCssColor(value: string): Rgba {
    const match = /^rgba?\(([^)]+)\)$/u.exec(value.trim());
    if (match === null) {
        throw new Error(`Unreadable computed color: ${value}`);
    }
    const channels = match[1]
        .split(/[\s,/]+/)
        .filter(Boolean)
        .map(Number);
    const [red, green, blue] = channels;
    return { red, green, blue, alpha: channels[3] ?? 1 };
}

function relativeLuminance(red: number, green: number, blue: number): number {
    const linear = (channel: number): number => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

function contrastRatio(first: number, second: number): number {
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

async function readScreenshotPixels(page: Page, png: Buffer): Promise<number[]> {
    return page.evaluate(async (base64) => {
        const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (context === null) {
            throw new Error('Could not read the rendered button pixels');
        }
        context.drawImage(image, 0, 0);
        image.close();
        return Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data);
    }, png.toString('base64'));
}

/** Every pixel of the button's painted background, against the composited label ink. */
async function minimumButtonLabelContrast(button: Locator): Promise<number> {
    await button.scrollIntoViewIfNeeded();
    const state = await button.evaluate(async (element: HTMLElement) => {
        const deadline = performance.now() + 5_000;
        let transitionsSettled = false;
        while (!transitionsSettled) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            const animations = element.getAnimations({ subtree: true });
            let ancestor = element.parentElement;
            while (ancestor !== null) {
                animations.push(...ancestor.getAnimations());
                ancestor = ancestor.parentElement;
            }
            const pending = animations.filter(
                (animation) =>
                    animation.playState !== 'finished' && Number.isFinite(animation.effect?.getComputedTiming().endTime)
            );
            if (pending.length === 0) {
                transitionsSettled = true;
                continue;
            }
            const remaining = deadline - performance.now();
            if (remaining <= 0) {
                throw new Error('Button contrast transitions did not settle');
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                const settled = await Promise.race([
                    Promise.all(
                        pending.map(async (animation) => {
                            try {
                                await animation.finished;
                            } catch (error) {
                                if (!(error instanceof DOMException) || error.name !== 'AbortError') {
                                    throw error;
                                }
                            }
                        })
                    ).then(() => true),
                    new Promise<boolean>((resolve) => {
                        timer = setTimeout(() => resolve(false), remaining);
                    }),
                ]);
                if (!settled) {
                    throw new Error('Button contrast transitions did not settle');
                }
            } finally {
                clearTimeout(timer);
            }
        }
        let opacity = 1;
        let current: HTMLElement | null = element;
        while (current !== null) {
            opacity *= Number(getComputedStyle(current).opacity);
            current = current.parentElement;
        }
        const style = getComputedStyle(element);
        return { color: style.color, opacity };
    });
    await button.evaluate((element: HTMLElement) => element.setAttribute('data-contrast-probe', 'true'));
    let png: Buffer;
    try {
        const box = await button.boundingBox();
        if (box === null) {
            throw new Error('Could not locate the Generate MIDI button');
        }
        // The label sits on the painted interior: the rounded corners blend the
        // button surface with the page behind it and carry no glyph. Six pixels
        // also clear the border ring. Settle the enabled transition first.
        const inset = 6;
        png = await button.page().screenshot({
            animations: 'allow',
            clip: {
                x: box.x + inset,
                y: box.y + inset,
                width: box.width - inset * 2,
                height: box.height - inset * 2,
            },
            style: HIDE_GLYPH_PAINT,
        });
    } finally {
        await button.evaluate((element: HTMLElement) => element.removeAttribute('data-contrast-probe'));
    }
    const pixels = await readScreenshotPixels(button.page(), png);
    const color = parseCssColor(state.color);
    const alpha = color.alpha * state.opacity;
    let minimum = Infinity;
    for (let index = 0; index < pixels.length; index += 4) {
        const backdrop = relativeLuminance(pixels[index], pixels[index + 1], pixels[index + 2]);
        const ink = relativeLuminance(
            color.red * alpha + pixels[index] * (1 - alpha),
            color.green * alpha + pixels[index + 1] * (1 - alpha),
            color.blue * alpha + pixels[index + 2] * (1 - alpha)
        );
        minimum = Math.min(minimum, contrastRatio(ink, backdrop));
    }
    return minimum;
}

async function readToastGeometry(page: Page) {
    return page.evaluate(() => {
        const toast = document.querySelector<HTMLElement>('[data-testid="notification-toast"]');
        const header = document.querySelector<HTMLElement>('header[role="toolbar"]');
        const footer = document.querySelector<HTMLElement>('footer[aria-label="Application status"]');
        const heading = [...document.querySelectorAll('span')].find(
            (element) => element.textContent.trim() === 'Generate'
        );
        if (toast === null || header === null || footer === null || heading === undefined) {
            return null;
        }
        const toastRect = toast.getBoundingClientRect();
        const intersects = (left: DOMRect, right: DOMRect): boolean =>
            Math.min(left.right, right.right) > Math.max(left.left, right.left) &&
            Math.min(left.bottom, right.bottom) > Math.max(left.top, right.top);
        const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).filter((button) =>
            ['Patterns', 'AI'].includes(button.textContent.trim())
        );
        const interactive = Array.from(
            document.querySelectorAll<HTMLElement>(
                'button, a[href], input, textarea, select, [role="button"], [role="radio"], [role="slider"], [role="combobox"], [role="checkbox"], [role="switch"]'
            )
        ).filter((element) => !toast.contains(element));
        const overlaps = interactive.filter((element) => intersects(toastRect, element.getBoundingClientRect()));
        return {
            insideViewport:
                toastRect.left >= 0 &&
                toastRect.top >= 0 &&
                toastRect.right <= window.innerWidth &&
                toastRect.bottom <= window.innerHeight,
            clipped: toast.scrollWidth > toast.clientWidth || toast.scrollHeight > toast.clientHeight,
            overlapsHeader: intersects(toastRect, header.getBoundingClientRect()),
            overlapsFooter: intersects(toastRect, footer.getBoundingClientRect()),
            overlapsHeading: intersects(toastRect, heading.getBoundingClientRect()),
            overlapsTabs: tabs.some((tab) => intersects(toastRect, tab.getBoundingClientRect())),
            interactiveOverlaps: overlaps.map((element) => ({
                text: element.textContent.trim().slice(0, 60),
                ariaLabel: element.getAttribute('aria-label'),
            })),
            pointerEvents: getComputedStyle(toast).pointerEvents,
            dismissPointerEvents: getComputedStyle(
                toast.querySelector<HTMLElement>('button[aria-label="Dismiss notification"]')!
            ).pointerEvents,
        };
    });
}

test.use({ viewport: VIEWPORT });

for (const theme of ['light', 'dark'] as const) {
    test(`Generate MIDI stays readable and its no-provider notice clears the chrome in ${theme} theme`, async ({
        page,
    }) => {
        await setupWorkspace(page, {
            localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
        });
        await launch_new_project(page);
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`));
        await add_midi_track(page);
        await page
            .getByRole('grid', { name: /Track list/i })
            .getByRole('row')
            .filter({ hasText: /MIDI/i })
            .first()
            .click({ position: { x: 8, y: 8 } });

        await choose_view_entry(page, 'toggle-generate');
        await page.getByRole('button', { name: 'AI', exact: true }).click();
        const generate = page.getByRole('button', { name: /Generate MIDI/ }).first();
        await expect(generate).toBeDisabled();
        // Unavailable-key label floor is 3:1 (`docs/design-system.md:33`); enabled label text stays at 4.5:1.
        expect(
            await minimumButtonLabelContrast(generate),
            `${theme} disabled Generate MIDI label contrast`
        ).toBeGreaterThanOrEqual(3);

        await page.getByRole('button', { name: 'EDM / House', exact: true }).click();
        await page.getByRole('button', { name: 'Upbeat', exact: true }).click();
        await page.getByRole('button', { name: 'Analog Synth', exact: true }).click();
        await page.getByPlaceholder('e.g. jazzy chord progression in D minor').fill('short house groove');
        await expect(generate).toBeEnabled();
        expect(
            await minimumButtonLabelContrast(generate),
            `${theme} enabled Generate MIDI label contrast`
        ).toBeGreaterThanOrEqual(4.5);

        await generate.click();
        const toast = page.getByTestId('notification-toast');
        await expect(toast).toBeVisible();
        await expect(toast).toContainText(NO_BACKEND_NOTICE);
        await expect(page.getByTestId('notification-toast')).toHaveCount(1);
        await expect(page.getByRole('status').filter({ hasText: /No AI backend is configured/ })).toContainText(
            'using a built-in pattern instead'
        );
        await expect(page.getByTestId('selected-clip-note-count')).toBeVisible();

        const geometry = await readToastGeometry(page);
        expect(geometry).not.toBeNull();
        const observed = geometry!;
        expect(observed.insideViewport, 'toast stays inside the 1680x1020 viewport').toBe(true);
        expect(observed.clipped, 'the notice is not clipped by its own box').toBe(false);
        expect(observed.overlapsHeader, 'toast no longer crosses the transport toolbar').toBe(false);
        expect(observed.overlapsFooter, 'toast no longer covers the application status bar').toBe(false);
        expect(observed.overlapsHeading, 'toast no longer crosses the Generate heading').toBe(false);
        expect(observed.overlapsTabs, 'toast no longer crosses the Generate tabs').toBe(false);
        expect(observed.interactiveOverlaps, 'toast no longer covers controls').toEqual([]);
        expect(observed.pointerEvents).toBe('none');
        expect(observed.dismissPointerEvents).toBe('auto');
    });
}

test('button contrast measures ink and background after a transition', async ({ page }) => {
    await page.setContent(`<style>
        button { color: white; background: black; width: 160px; height: 40px; transition: color 500ms, background-color 500ms; }
        button.ready { color: black; background-color: white; }
    </style><button>Generate MIDI</button>`);
    const button = page.getByRole('button', { name: 'Generate MIDI' });
    await button.evaluate((element) => {
        if (getComputedStyle(element).color !== 'rgb(255, 255, 255)') {
            throw new Error('Expected initial white label');
        }
        element.classList.add('ready');
        const animations = element.getAnimations();
        if (animations.length === 0) {
            throw new Error('Expected button transitions');
        }
        for (const animation of animations) {
            animation.pause();
            animation.currentTime = 0;
        }
        const getAnimations = element.getAnimations.bind(element);
        element.getAnimations = (options) => {
            const pending = getAnimations(options);
            queueMicrotask(() => {
                for (const animation of pending) {
                    animation.finish();
                }
            });
            return pending;
        };
    });
    expect(await minimumButtonLabelContrast(button)).toBeGreaterThanOrEqual(4.5);
    await button.evaluate((element) => {
        (element as HTMLElement).style.color = '#ddd';
    });
    expect(await minimumButtonLabelContrast(button)).toBeLessThan(4.5);
});
