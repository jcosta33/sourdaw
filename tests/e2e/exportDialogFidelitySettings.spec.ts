import { expect, test } from './e2eTest';
import { launch_new_project, PREFERENCES_STORAGE_KEY, setupWorkspace } from './e2eUtils';

import type { Locator, Page } from '@playwright/test';

const THEMES = ['light', 'dark'] as const;
const VIEWPORTS = [
    { width: 1280, height: 800 },
    { width: 1500, height: 940 },
] as const;
const GEOMETRY_TOLERANCE = 0.5;
const MINIMUM_DESKTOP_DIALOG_WIDTH = 600;
const MAXIMUM_BIT_DEPTH_EMPTY_SPACE = 32;
const DISABLE_MOTION = '*, *::before, *::after { transition: none !important; animation: none !important; }';
const AS_MIXED_COPY =
    'No loudness gain is applied in As mixed. The true peak ceiling applies only when loudness normalization is selected.';
const R128_COPY =
    'Measures programme loudness and inter-sample peaks, then applies one gain to reach -14 LUFS without exceeding -1 dBTP.';
const EXPECTED_CARD_ORDER = ['Output channels', 'Sample Rate', 'Bit Depth', 'Dither', 'Loudness'];
const EXPECTED_MP3_CARD_ORDER = [...EXPECTED_CARD_ORDER, 'MP3 Quality'];
const DITHER_BUTTONS = ['Random', 'Repeatable', 'Off'];
const MP3_BITRATE_BUTTONS = ['96k', '128k', '192k', '320k'];

type Theme = (typeof THEMES)[number];
type Viewport = (typeof VIEWPORTS)[number];
type Rectangle = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type ButtonMeasurement = { label: string; rect: Rectangle };
type CardMeasurement = {
    title: string;
    rect: Rectangle;
    emptyBelowContent: number;
    overflowX: boolean;
    overflowY: boolean;
    buttons: ButtonMeasurement[];
};
type LabelMeasurement = { text: string; forId: string | null; rect: Rectangle; visible: boolean };
type FieldMeasurement = {
    id: string;
    ariaLabel: string | null;
    ariaDescribedby: string | null;
    describedTexts: string[];
    labels: LabelMeasurement[];
    unit: LabelMeasurement | null;
    unitSharesFieldRow: boolean;
    unitRightOfInput: boolean;
    rect: Rectangle;
    inLoudnessCard: boolean;
    partsInsideLoudnessCard: boolean;
    min: string | null;
    max: string | null;
    step: string | null;
    value: string | null;
    type: string | null;
};
type ControlMeasurement = { label: string; rect: Rectangle };
type ClippingMeasurement = { text: string; property: 'width' | 'height'; scroll: number; client: number };
type OverflowMeasurement = { pageX: boolean; dialogX: boolean; scrollportX: boolean; fidelityX: boolean };
type FidelityMeasurement = {
    dialogRect: Rectangle;
    scrollport: {
        rect: Rectangle;
        scrollTop: number;
        scrollHeight: number;
        clientHeight: number;
        scrollWidth: number;
        clientWidth: number;
        scrollPaddingBottom: string;
    };
    footerRect: Rectangle;
    fidelityRect: Rectangle;
    gridTemplateColumns: string;
    gridColumnCount: number;
    cards: CardMeasurement[];
    fields: FieldMeasurement[];
    paragraphs: string[];
    cardsInsideFidelity: boolean;
    clipping: ClippingMeasurement[];
    overflow: OverflowMeasurement;
    controlsIntersectingFooter: ControlMeasurement[];
    bottomMostControl: ControlMeasurement | null;
    lastContentBottom: number;
};

async function settle(page: Page): Promise<void> {
    await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    );
}

async function openExportDialog(page: Page, theme: Theme, viewport: Viewport): Promise<Locator> {
    await page.setViewportSize(viewport);
    expect(page.viewportSize()).toEqual(viewport);
    await setupWorkspace(page, {
        localStorage: [{ name: PREFERENCES_STORAGE_KEY, value: JSON.stringify({ json: { theme } }) }],
    });
    await launch_new_project(page);
    await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+E' : 'Control+Shift+E');
    const dialog = page.getByRole('dialog').filter({ hasText: /Export audio/i });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await page.addStyleTag({ content: DISABLE_MOTION });
    return dialog;
}

async function selectWav24AsMixed(dialog: Locator): Promise<void> {
    await expect(dialog.getByTestId('export-format-wav')).toHaveAttribute('aria-checked', 'true');
    await dialog.getByRole('button', { name: '24-bit', exact: true }).click();
    await dialog.getByRole('button', { name: 'As mixed', exact: true }).click();
    await expect(dialog.getByRole('spinbutton', { name: 'True peak ceiling', exact: true })).toBeVisible();
    await expect(dialog.getByRole('spinbutton', { name: 'Target loudness', exact: true })).toHaveCount(0);
}

async function scrollFidelityIntoView(dialog: Locator): Promise<void> {
    await dialog
        .getByText('Fidelity', { exact: true })
        .first()
        .evaluate((element) => {
            (element.closest('section') ?? element).scrollIntoView({ block: 'center' });
        });
    await settle(dialog.page());
}

async function scrollBodyTo(dialog: Locator, position: 'top' | 'bottom'): Promise<void> {
    await dialog.evaluate((dialogElement, where) => {
        const scrollport = Array.from(dialogElement.querySelectorAll('*')).find((element) => {
            const style = getComputedStyle(element);
            return (
                (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
                element.scrollHeight > element.clientHeight
            );
        });
        if (!scrollport) {
            throw new Error('Export dialog scrollport not found');
        }
        scrollport.scrollTop = where === 'top' ? 0 : scrollport.scrollHeight;
    }, position);
    await settle(dialog.page());
}

async function measureFidelity(dialog: Locator): Promise<FidelityMeasurement> {
    return dialog.evaluate((dialogElement, tolerance) => {
        const round = (value: number): number => Math.round(value * 100) / 100;
        const rectOf = (element: Element): Rectangle => {
            const rectangle = element.getBoundingClientRect();
            return {
                left: round(rectangle.left),
                top: round(rectangle.top),
                right: round(rectangle.right),
                bottom: round(rectangle.bottom),
                width: round(rectangle.width),
                height: round(rectangle.height),
            };
        };
        const isRendered = (element: Element): boolean => {
            const rectangle = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            return (
                rectangle.width > 0 && rectangle.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
            );
        };
        const textLeaf = (root: Element, text: string): Element | undefined =>
            Array.from(root.querySelectorAll('*')).find(
                (element) => element.children.length === 0 && element.textContent.trim() === text
            );
        const fidelityHeading = textLeaf(dialogElement, 'Fidelity');
        const fidelity = fidelityHeading?.closest('section') ?? null;
        if (fidelity === null) {
            throw new Error('Fidelity section not found');
        }
        const fidelityGrid = fidelity.lastElementChild;
        if (fidelityGrid === null) {
            throw new Error('Fidelity card grid not found');
        }
        const gridTemplateColumns = getComputedStyle(fidelityGrid).gridTemplateColumns;
        const gridColumnCount = gridTemplateColumns.split(/\s+/).filter((track) => track.length > 0).length;
        const cardElements = Array.from(fidelityGrid.children);
        const cards: CardMeasurement[] = cardElements.map((card) => {
            const cardRectangle = rectOf(card);
            const contentBottom = Math.max(
                cardRectangle.top,
                ...Array.from(card.querySelectorAll('*'))
                    .filter(isRendered)
                    .map((descendant) => descendant.getBoundingClientRect().bottom)
            );
            const title = (card.firstElementChild?.textContent ?? '').trim().split('\n')[0].trim();
            return {
                title,
                rect: cardRectangle,
                emptyBelowContent: round(cardRectangle.bottom - contentBottom),
                overflowX: card.scrollWidth > card.clientWidth + 1,
                overflowY: card.scrollHeight > card.clientHeight + 1,
                buttons: Array.from(card.querySelectorAll('button')).map((button) => ({
                    label: button.textContent.trim(),
                    rect: rectOf(button),
                })),
            };
        });

        const scrollport =
            Array.from(dialogElement.querySelectorAll('*')).find((element) => {
                const style = getComputedStyle(element);
                return (
                    (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
                    element.scrollHeight > element.clientHeight
                );
            }) ??
            Array.from(dialogElement.querySelectorAll('*')).find((element) => {
                const style = getComputedStyle(element);
                return style.overflowY === 'auto' || style.overflowY === 'scroll';
            });
        if (!scrollport) {
            throw new Error('Export dialog scrollport not found');
        }
        const scrollportRect = rectOf(scrollport);
        const scrollPaddingBottom = getComputedStyle(scrollport).scrollPaddingBottom;
        const cancel = dialogElement.querySelector('[data-testid="export-cancel"]');
        const footer = cancel?.parentElement ?? null;
        if (footer === null) {
            throw new Error('Export dialog footer not found');
        }
        const footerRect = rectOf(footer);
        const fidelityRect = rectOf(fidelity);

        const interactiveSelector =
            'button, input, select, textarea, a[href], [role="button"], [role="checkbox"], [role="radio"], [role="spinbutton"]';
        const controls = Array.from(new Set(Array.from(scrollport.querySelectorAll(interactiveSelector))))
            .filter(isRendered)
            .map((element) => {
                const ariaLabel = element.getAttribute('aria-label');
                const text = element.textContent.trim();
                let label = ariaLabel;
                if (label === null) {
                    if (text.length > 0) {
                        label = text;
                    } else if (element.id.length > 0) {
                        label = `#${element.id}`;
                    } else {
                        label = element.tagName.toLowerCase();
                    }
                }
                return { label, rect: rectOf(element) };
            });
        const controlsIntersectingFooter = controls.filter((control) => {
            const overlapWidth =
                Math.min(control.rect.right, footerRect.right) - Math.max(control.rect.left, footerRect.left);
            const overlapHeight =
                Math.min(control.rect.bottom, footerRect.bottom) - Math.max(control.rect.top, footerRect.top);
            return overlapWidth > tolerance && overlapHeight > tolerance;
        });
        const bottomMostControl = controls.reduce<ControlMeasurement | null>(
            (lowest, control) => (lowest === null || control.rect.bottom > lowest.rect.bottom ? control : lowest),
            null
        );
        const lastContentBottom = Math.max(
            scrollportRect.top,
            ...Array.from(scrollport.querySelectorAll('*'))
                .filter(isRendered)
                .map((element) => element.getBoundingClientRect().bottom)
        );

        const loudnessCard = cardElements.find(
            (card) => (card.firstElementChild?.textContent ?? '').trim().split('\n')[0].trim() === 'Loudness'
        );
        const loudnessRect = loudnessCard ? rectOf(loudnessCard) : null;
        const fieldElements = Array.from(fidelity.querySelectorAll<HTMLInputElement>('input[type="number"]'));
        const fields: FieldMeasurement[] = fieldElements.map((input) => {
            const describedIds = (input.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
            const describedElements = describedIds
                .map((id) => dialogElement.querySelector(`#${CSS.escape(id)}`))
                .filter((element): element is Element => element !== null);
            const unitElement =
                describedElements.find(
                    (element) => element.textContent.trim() === 'LUFS' || element.textContent.trim() === 'dBTP'
                ) ?? null;
            const labelElements = Array.from(input.labels ?? []);
            const inputRect = rectOf(input);
            const unitRect = unitElement ? rectOf(unitElement) : null;
            const parts: Element[] = [input, ...labelElements];
            if (unitElement !== null) {
                parts.push(unitElement);
            }
            const partsInsideLoudnessCard =
                loudnessRect !== null &&
                parts.every((part) => {
                    const rectangle = rectOf(part);
                    return (
                        rectangle.left >= loudnessRect.left - tolerance &&
                        rectangle.right <= loudnessRect.right + tolerance &&
                        rectangle.top >= loudnessRect.top - tolerance &&
                        rectangle.bottom <= loudnessRect.bottom + tolerance
                    );
                });
            let unit: LabelMeasurement | null = null;
            if (unitElement !== null && unitRect !== null) {
                unit = {
                    text: unitElement.textContent.trim(),
                    forId: null,
                    rect: unitRect,
                    visible: isRendered(unitElement),
                };
            }
            return {
                id: input.id,
                ariaLabel: input.getAttribute('aria-label'),
                ariaDescribedby: input.getAttribute('aria-describedby'),
                describedTexts: describedElements.map((element) => element.textContent.replaceAll(/\s+/g, ' ').trim()),
                labels: labelElements.map((label) => ({
                    text: label.textContent.trim(),
                    forId: label.getAttribute('for'),
                    rect: rectOf(label),
                    visible: isRendered(label),
                })),
                unit,
                unitSharesFieldRow: unitElement !== null && unitElement.parentElement === input.parentElement,
                unitRightOfInput:
                    unitRect !== null &&
                    unitRect.left >= inputRect.right - tolerance &&
                    unitRect.top < inputRect.bottom &&
                    unitRect.bottom > inputRect.top,
                rect: inputRect,
                inLoudnessCard: loudnessCard?.contains(input) ?? false,
                partsInsideLoudnessCard,
                min: input.getAttribute('min'),
                max: input.getAttribute('max'),
                step: input.getAttribute('step'),
                value: input.value,
                type: input.getAttribute('type'),
            };
        });

        const clipping: ClippingMeasurement[] = [];
        for (const element of Array.from(fidelity.querySelectorAll('*'))) {
            if (!isRendered(element) || element.clientWidth <= 0 || element.clientHeight <= 0) {
                continue;
            }
            const hasDirectText = Array.from(element.childNodes).some(
                (node) => node.nodeType === Node.TEXT_NODE && (node.textContent?.trim() ?? '').length > 0
            );
            if (!hasDirectText) {
                continue;
            }
            const text = element.textContent.replaceAll(/\s+/g, ' ').trim();
            if (element.scrollWidth > element.clientWidth + 1) {
                clipping.push({
                    text,
                    property: 'width',
                    scroll: element.scrollWidth,
                    client: element.clientWidth,
                });
            }
            if (element.scrollHeight > element.clientHeight + 1) {
                clipping.push({
                    text,
                    property: 'height',
                    scroll: element.scrollHeight,
                    client: element.clientHeight,
                });
            }
        }

        const cardsInsideFidelity = cardElements.every((card) => {
            const cardRectangle = rectOf(card);
            return (
                cardRectangle.left >= fidelityRect.left - tolerance &&
                cardRectangle.right <= fidelityRect.right + tolerance &&
                cardRectangle.top >= fidelityRect.top - tolerance &&
                cardRectangle.bottom <= fidelityRect.bottom + tolerance
            );
        });

        return {
            dialogRect: rectOf(dialogElement),
            scrollport: {
                rect: scrollportRect,
                scrollTop: round(scrollport.scrollTop),
                scrollHeight: scrollport.scrollHeight,
                clientHeight: scrollport.clientHeight,
                scrollWidth: scrollport.scrollWidth,
                clientWidth: scrollport.clientWidth,
                scrollPaddingBottom,
            },
            footerRect,
            fidelityRect,
            gridTemplateColumns,
            gridColumnCount,
            cards,
            fields,
            paragraphs: Array.from(fidelity.querySelectorAll('p')).map((paragraph) =>
                paragraph.textContent.replaceAll(/\s+/g, ' ').trim()
            ),
            cardsInsideFidelity,
            clipping,
            overflow: {
                pageX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
                dialogX: dialogElement.scrollWidth > dialogElement.clientWidth + 1,
                scrollportX: scrollport.scrollWidth > scrollport.clientWidth + 1,
                fidelityX: fidelity.scrollWidth > fidelity.clientWidth + 1,
            },
            controlsIntersectingFooter,
            bottomMostControl,
            lastContentBottom: round(lastContentBottom),
        };
    }, GEOMETRY_TOLERANCE);
}

function cardNamed(measurement: FidelityMeasurement, title: string): CardMeasurement {
    const card = measurement.cards.find((candidate) => candidate.title === title);
    if (!card) {
        throw new Error(`Fidelity ${title} card is missing: ${measurement.cards.map((card) => card.title).join(', ')}`);
    }
    return card;
}

function fieldNamed(measurement: FidelityMeasurement, label: string): FieldMeasurement {
    const field = measurement.fields.find(
        (candidate) => candidate.labels.some((fieldLabel) => fieldLabel.text === label) || candidate.ariaLabel === label
    );
    if (!field) {
        throw new Error(`Fidelity ${label} field is missing its visible label`);
    }
    return field;
}

function assertGeometry(
    measurement: FidelityMeasurement,
    context: string,
    viewport: Viewport,
    expectedCardOrder: readonly string[] = EXPECTED_CARD_ORDER
): void {
    expect
        .soft(measurement.dialogRect.width, `${context}: the dialog is comfortably widened`)
        .toBeGreaterThanOrEqual(MINIMUM_DESKTOP_DIALOG_WIDTH);
    expect
        .soft(measurement.dialogRect.left, `${context}: the dialog stays inside the viewport on the left`)
        .toBeGreaterThanOrEqual(-GEOMETRY_TOLERANCE);
    expect
        .soft(measurement.dialogRect.right, `${context}: the dialog stays inside the viewport on the right`)
        .toBeLessThanOrEqual(viewport.width + GEOMETRY_TOLERANCE);
    expect
        .soft(
            measurement.cards.map((card) => card.title),
            `${context}: Fidelity has the expected card order`
        )
        .toEqual(expectedCardOrder);
    expect
        .soft(measurement.gridColumnCount, `${context}: the Fidelity grid computes exactly two column tracks`)
        .toBe(2);
    assertCardSpansEnvelope(measurement, 'Loudness', context);
    expect
        .soft(
            Number.parseFloat(measurement.scrollport.scrollPaddingBottom),
            `${context}: the scrollport pins bottom focus clearance`
        )
        .toBeGreaterThan(0);
    expect
        .soft(
            cardNamed(measurement, 'Bit Depth').emptyBelowContent,
            `${context}: Bit Depth does not stretch beside a taller neighbour`
        )
        .toBeLessThanOrEqual(MAXIMUM_BIT_DEPTH_EMPTY_SPACE);

    const dither = cardNamed(measurement, 'Dither');
    expect
        .soft(
            dither.buttons.map((button) => button.label),
            `${context}: Dither offers its three choices`
        )
        .toEqual(DITHER_BUTTONS);
    if (dither.buttons.length === DITHER_BUTTONS.length) {
        const tops = dither.buttons.map((button) => button.rect.top);
        expect
            .soft(Math.max(...tops) - Math.min(...tops), `${context}: Dither buttons share one row`)
            .toBeLessThanOrEqual(GEOMETRY_TOLERANCE);
        for (const button of dither.buttons) {
            expect
                .soft(button.rect.left, `${context}: Dither ${button.label} does not overflow left`)
                .toBeGreaterThanOrEqual(dither.rect.left - GEOMETRY_TOLERANCE);
            expect
                .soft(button.rect.right, `${context}: Dither ${button.label} does not overflow right`)
                .toBeLessThanOrEqual(dither.rect.right + GEOMETRY_TOLERANCE);
        }
    }
    expect.soft(measurement.cardsInsideFidelity, `${context}: Fidelity cards stay inside the section`).toBe(true);
    // dialog.scrollWidth is intentionally not asserted: the pre-existing header's
    // -1.5rem horizontal margins overhang by 24px and are clipped by overflow-hidden.
    expect
        .soft(measurement.overflow, `${context}: no horizontal overflow in the page, scrollport, or Fidelity section`)
        .toMatchObject({
            pageX: false,
            scrollportX: false,
            fidelityX: false,
        });
    expect
        .soft(
            measurement.cards.filter((card) => card.overflowX || card.overflowY).map((card) => card.title),
            `${context}: no Fidelity card overflows its own box`
        )
        .toEqual([]);
    expect.soft(measurement.clipping, `${context}: no Fidelity card text is clipped`).toEqual([]);
    expect
        .soft(measurement.scrollport.rect.bottom, `${context}: the scrollport ends at the footer boundary`)
        .toBeLessThanOrEqual(measurement.footerRect.top + GEOMETRY_TOLERANCE);
}

function assertCardSpansEnvelope(measurement: FidelityMeasurement, title: string, context: string): void {
    const card = cardNamed(measurement, title);
    const envelopeLeft = Math.min(...measurement.cards.map((candidate) => candidate.rect.left));
    const envelopeRight = Math.max(...measurement.cards.map((candidate) => candidate.rect.right));
    expect
        .soft(Math.abs(card.rect.left - envelopeLeft), `${context}: ${title} starts at the Fidelity card envelope`)
        .toBeLessThanOrEqual(GEOMETRY_TOLERANCE);
    expect
        .soft(Math.abs(card.rect.right - envelopeRight), `${context}: ${title} ends at the Fidelity card envelope`)
        .toBeLessThanOrEqual(GEOMETRY_TOLERANCE);
}

function assertFooterIntersectionFree(measurement: FidelityMeasurement, context: string): void {
    expect
        .soft(measurement.controlsIntersectingFooter, `${context}: no body control intersects the footer`)
        .toEqual([]);
}

function assertMaxScrollFooterClear(measurement: FidelityMeasurement, context: string): void {
    assertFooterIntersectionFree(measurement, context);
    expect
        .soft(measurement.lastContentBottom, `${context}: the last content clears the footer`)
        .toBeLessThanOrEqual(measurement.footerRect.top + GEOMETRY_TOLERANCE);
    const last = measurement.bottomMostControl;
    expect.soft(last, `${context}: the body has an interactive control`).not.toBeNull();
    if (last) {
        expect
            .soft(last.rect.top, `${context}: the last control is not clipped at the scrollport top`)
            .toBeGreaterThanOrEqual(measurement.scrollport.rect.top - GEOMETRY_TOLERANCE);
        expect
            .soft(last.rect.bottom, `${context}: the last control is fully above the footer`)
            .toBeLessThanOrEqual(measurement.footerRect.top + GEOMETRY_TOLERANCE);
        expect
            .soft(last.rect.bottom, `${context}: the last control is fully inside the scrollport`)
            .toBeLessThanOrEqual(measurement.scrollport.rect.bottom + GEOMETRY_TOLERANCE);
    }
}

function assertFieldParts(field: FieldMeasurement, context: string, unit: string): void {
    expect
        .soft(
            field.labels.some((label) => {
                return label.text === context && label.forId === field.id && label.visible;
            }),
            `${context}: has a visible label whose for attribute targets the field`
        )
        .toBe(true);
    expect.soft(field.unit?.text, `${context}: has an adjacent ${unit} unit`).toBe(unit);
    expect.soft(field.unit?.visible, `${context}: the ${unit} unit is visible`).toBe(true);
    expect.soft(field.unitSharesFieldRow, `${context}: the ${unit} unit shares the field row`).toBe(true);
    expect.soft(field.unitRightOfInput, `${context}: the ${unit} unit sits beside the field`).toBe(true);
    expect.soft(field.type, `${context}: is a number input`).toBe('number');
    expect.soft(field.inLoudnessCard, `${context}: lives in the Loudness card`).toBe(true);
    expect.soft(field.partsInsideLoudnessCard, `${context}: field, label and unit stay inside the card`).toBe(true);
}

function assertFocusedFieldClear(field: FieldMeasurement, measurement: FidelityMeasurement, context: string): void {
    expect
        .soft(field.rect.top, `${context}: focused field stays inside the scrollport at the top`)
        .toBeGreaterThanOrEqual(measurement.scrollport.rect.top - GEOMETRY_TOLERANCE);
    expect
        .soft(field.rect.bottom, `${context}: focused field stays inside the scrollport at the bottom`)
        .toBeLessThanOrEqual(measurement.scrollport.rect.bottom - 4);
    expect
        .soft(field.rect.bottom, `${context}: focused field is never clipped by the footer`)
        .toBeLessThanOrEqual(measurement.footerRect.top - GEOMETRY_TOLERANCE);
}

async function assertAsMixedState(dialog: Locator, measurement: FidelityMeasurement): Promise<void> {
    await expect(dialog.getByRole('spinbutton', { name: 'True peak ceiling', exact: true })).toHaveRole('spinbutton');
    await expect(dialog.getByRole('spinbutton', { name: 'True peak ceiling', exact: true })).toHaveAccessibleName(
        'True peak ceiling'
    );
    await expect(dialog.getByRole('spinbutton', { name: 'Target loudness', exact: true })).toHaveCount(0);
    expect.soft(measurement.fields, 'As mixed shows only the true peak ceiling field').toHaveLength(1);

    const ceiling = fieldNamed(measurement, 'True peak ceiling');
    assertFieldParts(ceiling, 'True peak ceiling', 'dBTP');
    expect.soft(ceiling.ariaLabel, 'As mixed: the visible label names the field without aria-label').toBeNull();
    expect
        .soft(ceiling.describedTexts.join(' '), 'As mixed: description includes the unit and applicability')
        .toContain(AS_MIXED_COPY);
    expect(ceiling.describedTexts.join(' ')).toContain('dBTP');
    expect.soft(measurement.paragraphs, 'As mixed: shows the state-accurate copy').toContain(AS_MIXED_COPY);
    expect
        .soft(
            measurement.paragraphs.some((paragraph) => paragraph.includes('Measures programme loudness')),
            'As mixed: does not claim to measure programme loudness'
        )
        .toBe(false);
    expect.soft(ceiling.min, 'True peak ceiling min').toBe('-20');
    expect.soft(ceiling.max, 'True peak ceiling max').toBe('0');
    expect.soft(ceiling.step, 'True peak ceiling step').toBe('0.1');
    expect.soft(ceiling.value, 'True peak ceiling default').toBe('-1');
}

async function assertR128State(dialog: Locator, measurement: FidelityMeasurement): Promise<void> {
    await expect(dialog.getByRole('spinbutton', { name: 'Target loudness', exact: true })).toHaveRole('spinbutton');
    await expect(dialog.getByRole('spinbutton', { name: 'Target loudness', exact: true })).toHaveAccessibleName(
        'Target loudness'
    );
    await expect(dialog.getByRole('spinbutton', { name: 'True peak ceiling', exact: true })).toHaveRole('spinbutton');
    await expect(dialog.getByRole('spinbutton', { name: 'True peak ceiling', exact: true })).toHaveAccessibleName(
        'True peak ceiling'
    );
    expect.soft(measurement.fields, 'R128 shows both loudness fields').toHaveLength(2);

    const target = fieldNamed(measurement, 'Target loudness');
    const ceiling = fieldNamed(measurement, 'True peak ceiling');
    assertFieldParts(target, 'Target loudness', 'LUFS');
    assertFieldParts(ceiling, 'True peak ceiling', 'dBTP');
    expect.soft(target.ariaLabel, 'R128: the visible label names the target field without aria-label').toBeNull();
    expect
        .soft(target.describedTexts.join(' '), 'R128: target description includes the unit and copy')
        .toContain(R128_COPY);
    expect.soft(target.describedTexts.join(' '), 'R128: target description includes LUFS').toContain('LUFS');
    expect
        .soft(ceiling.describedTexts.join(' '), 'R128: ceiling description includes the unit and copy')
        .toContain(R128_COPY);
    expect.soft(measurement.paragraphs, 'R128: shows the state-accurate copy').toContain(R128_COPY);
    expect
        .soft(
            measurement.paragraphs.some((paragraph) => paragraph === AS_MIXED_COPY),
            'R128: no longer shows the As mixed copy'
        )
        .toBe(false);
    expect.soft(target.min, 'Target loudness min').toBe('-70');
    expect.soft(target.max, 'Target loudness max').toBe('-1');
    expect.soft(target.step, 'Target loudness step').toBe('0.1');
    expect.soft(target.value, 'Target loudness default').toBe('-14');
    expect.soft(ceiling.value, 'True peak ceiling default').toBe('-1');
}

for (const theme of THEMES) {
    for (const viewport of VIEWPORTS) {
        const viewportLabel = `${viewport.width}x${viewport.height}`;
        test(`Fidelity settings stay labelled, accurate and contained in ${theme} theme at ${viewportLabel}`, async ({
            page,
        }, testInfo) => {
            const context = `${theme} ${viewportLabel}`;
            const dialog = await openExportDialog(page, theme, viewport);
            await selectWav24AsMixed(dialog);
            await scrollFidelityIntoView(dialog);

            const asMixed = await measureFidelity(dialog);
            assertGeometry(asMixed, `${context} As mixed`, viewport);
            await assertAsMixedState(dialog, asMixed);
            assertFooterIntersectionFree(asMixed, `${context} As mixed at Fidelity`);

            await scrollBodyTo(dialog, 'bottom');
            const asMixedBottom = await measureFidelity(dialog);
            assertMaxScrollFooterClear(asMixedBottom, `${context} As mixed at max scroll`);
            expect
                .soft(
                    asMixedBottom.scrollport.scrollHeight -
                        (asMixedBottom.scrollport.scrollTop + asMixedBottom.scrollport.clientHeight),
                    `${context} As mixed: scrolling reaches the bottom`
                )
                .toBeLessThanOrEqual(1);

            await scrollBodyTo(dialog, 'top');
            const ceiling = dialog.getByRole('spinbutton', { name: 'True peak ceiling', exact: true });
            const lufsButton = dialog.getByRole('button', { name: '-14 LUFS', exact: true });
            await lufsButton.evaluate((element) => element.focus());
            await expect(lufsButton).toBeFocused();
            await lufsButton.evaluate((element) => element.scrollIntoView({ block: 'end' }));
            await settle(page);
            const beforeTab = await measureFidelity(dialog);
            const belowScrollport = fieldNamed(beforeTab, 'True peak ceiling');
            expect
                .soft(belowScrollport.rect.top, `${context}: the next Tab target starts below the scrollport`)
                .toBeGreaterThanOrEqual(beforeTab.scrollport.rect.bottom - GEOMETRY_TOLERANCE);

            await page.keyboard.press('Tab');
            await settle(page);
            await expect(ceiling).toBeFocused();
            const focused = await measureFidelity(dialog);
            const focusedCeiling = fieldNamed(focused, 'True peak ceiling');
            expect
                .soft(
                    focusedCeiling.rect.top,
                    `${context}: focused true peak ceiling stays inside the scrollport at the top`
                )
                .toBeGreaterThanOrEqual(focused.scrollport.rect.top - GEOMETRY_TOLERANCE);
            expect
                .soft(
                    focusedCeiling.rect.bottom,
                    `${context}: focused true peak ceiling stays inside the scrollport at the bottom`
                )
                .toBeLessThanOrEqual(focused.scrollport.rect.bottom - 4);
            expect
                .soft(
                    focusedCeiling.rect.bottom,
                    `${context}: focused true peak ceiling is never clipped by the footer`
                )
                .toBeLessThanOrEqual(focused.footerRect.top - GEOMETRY_TOLERANCE);

            await lufsButton.click();
            const targetLoudness = dialog.getByRole('spinbutton', { name: 'Target loudness', exact: true });
            await expect(targetLoudness).toBeVisible();
            await scrollFidelityIntoView(dialog);
            const r128 = await measureFidelity(dialog);
            assertGeometry(r128, `${context} R128`, viewport);
            await assertR128State(dialog, r128);
            assertFooterIntersectionFree(r128, `${context} R128 at Fidelity`);

            await lufsButton.evaluate((element) => element.focus());
            await expect(lufsButton).toBeFocused();
            await page.keyboard.press('Tab');
            await settle(page);
            await expect(targetLoudness).toBeFocused();
            const targetFocused = await measureFidelity(dialog);
            assertFocusedFieldClear(
                fieldNamed(targetFocused, 'Target loudness'),
                targetFocused,
                `${context} R128 Target loudness after Tab`
            );
            await page.keyboard.press('Tab');
            await settle(page);
            await expect(ceiling).toBeFocused();
            const ceilingFocusedR128 = await measureFidelity(dialog);
            assertFocusedFieldClear(
                fieldNamed(ceilingFocusedR128, 'True peak ceiling'),
                ceilingFocusedR128,
                `${context} R128 True peak ceiling after Tab`
            );

            await scrollBodyTo(dialog, 'bottom');
            const r128Bottom = await measureFidelity(dialog);
            assertMaxScrollFooterClear(r128Bottom, `${context} R128 at max scroll`);

            await scrollFidelityIntoView(dialog);
            const screenshot = await dialog.screenshot({ animations: 'disabled' });
            await testInfo.attach(`export-dialog-fidelity-${theme}-${viewportLabel}.png`, {
                body: screenshot,
                contentType: 'image/png',
            });

            const mp3Checkbox = dialog.getByTestId('export-format-mp3');
            await mp3Checkbox.click();
            await expect(mp3Checkbox).toHaveAttribute('aria-checked', 'true');
            await scrollFidelityIntoView(dialog);
            const mp3 = await measureFidelity(dialog);
            assertGeometry(mp3, `${context} MP3`, viewport, EXPECTED_MP3_CARD_ORDER);
            assertCardSpansEnvelope(mp3, 'MP3 Quality', `${context} MP3`);
            await assertR128State(dialog, mp3);
            const mp3Quality = cardNamed(mp3, 'MP3 Quality');
            expect
                .soft(
                    mp3Quality.buttons.map((button) => button.label),
                    `${context} MP3: MP3 Quality offers its four bitrates`
                )
                .toEqual(MP3_BITRATE_BUTTONS);
            for (const button of mp3Quality.buttons) {
                expect
                    .soft(button.rect.left, `${context} MP3: ${button.label} does not overflow left`)
                    .toBeGreaterThanOrEqual(mp3Quality.rect.left - GEOMETRY_TOLERANCE);
                expect
                    .soft(button.rect.right, `${context} MP3: ${button.label} does not overflow right`)
                    .toBeLessThanOrEqual(mp3Quality.rect.right + GEOMETRY_TOLERANCE);
                expect
                    .soft(button.rect.top, `${context} MP3: ${button.label} does not overflow top`)
                    .toBeGreaterThanOrEqual(mp3Quality.rect.top - GEOMETRY_TOLERANCE);
                expect
                    .soft(button.rect.bottom, `${context} MP3: ${button.label} does not overflow bottom`)
                    .toBeLessThanOrEqual(mp3Quality.rect.bottom + GEOMETRY_TOLERANCE);
            }
            assertFooterIntersectionFree(mp3, `${context} MP3 at Fidelity`);
            await scrollBodyTo(dialog, 'bottom');
            const mp3Bottom = await measureFidelity(dialog);
            assertMaxScrollFooterClear(mp3Bottom, `${context} MP3 at max scroll`);
            await scrollFidelityIntoView(dialog);
            const mp3Screenshot = await dialog.screenshot({ animations: 'disabled' });
            await testInfo.attach(`export-dialog-fidelity-mp3-${theme}-${viewportLabel}.png`, {
                body: mp3Screenshot,
                contentType: 'image/png',
            });
            await testInfo.attach('export-dialog-fidelity.json', {
                body: JSON.stringify(
                    {
                        theme,
                        viewport,
                        asMixed,
                        asMixedBottom,
                        beforeTab,
                        focused,
                        r128,
                        r128Bottom,
                        targetFocused,
                        ceilingFocusedR128,
                        mp3,
                        mp3Bottom,
                    },
                    null,
                    2
                ),
                contentType: 'application/json',
            });
        });
    }
}
