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
/** Short enough that the settings cannot all be on screen, so keyboard focus has to scroll. */
const SCROLLING_VIEWPORT_HEIGHT = 420;
const DISABLE_MOTION = '*, *::before, *::after { transition: none !important; animation: none !important; }';
const AS_MIXED_COPY =
    'No loudness gain is applied in As mixed. The true peak ceiling applies only when loudness normalization is selected.';
const R128_COPY =
    'Measures programme loudness and inter-sample peaks, then applies one gain to reach −14 LUFS without exceeding −1.0 dBTP.';
const AS_MIXED_ROW_ORDER = ['Sample rate', 'Channels', 'Bit depth', 'Loudness', 'Dither', 'True peak ceiling'];
const R128_ROW_ORDER = [
    'Sample rate',
    'Channels',
    'Bit depth',
    'Loudness',
    'Dither',
    'Target loudness',
    'True peak ceiling',
];
const MP3_ROW_ORDER = [
    'Sample rate',
    'Channels',
    'Bit depth',
    'Loudness',
    'Dither',
    'Target loudness',
    'MP3 quality',
    'True peak ceiling',
];
const MP3_AS_MIXED_ROW_ORDER = [
    'Sample rate',
    'Channels',
    'Bit depth',
    'Loudness',
    'Dither',
    'MP3 quality',
    'True peak ceiling',
];
const LEFT_COLUMN_NAMES = ['Sample rate', 'Bit depth', 'Dither', 'MP3 quality'];
const DITHER_BUTTONS = ['Random', 'Repeatable', 'Off'];
const MP3_BITRATE_BUTTONS = ['96k', '128k', '192k', '320k'];

type Theme = (typeof THEMES)[number];
type Viewport = (typeof VIEWPORTS)[number];
type Rectangle = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type ButtonMeasurement = { label: string; rect: Rectangle };
type RowMeasurement = {
    title: string;
    rect: Rectangle;
    nameRect: Rectangle;
    controlRect: Rectangle;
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
    unitInsideFieldAtRight: boolean;
    rect: Rectangle;
    rowTitle: string | null;
    partsInsideRow: boolean;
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
    rows: RowMeasurement[];
    fields: FieldMeasurement[];
    paragraphs: string[];
    rowsInsideFidelity: boolean;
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
    await expect(dialog.getByTestId('export-format-wav')).toBeChecked();
    await dialog.getByRole('radio', { name: '24-bit', exact: true }).click();
    await dialog.getByRole('radio', { name: 'As mixed', exact: true }).click();
    await expect(dialog.getByRole('spinbutton', { name: 'True peak ceiling', exact: true })).toBeVisible();
    await expect(dialog.getByRole('spinbutton', { name: 'Target loudness', exact: true })).toHaveCount(0);
}

async function scrollFidelityIntoView(dialog: Locator): Promise<void> {
    await dialog
        .getByText('Ingredients', { exact: true })
        .first()
        .evaluate((element) => {
            (element.closest('section') ?? element).scrollIntoView({ block: 'center' });
        });
    await settle(dialog.page());
}

async function scrollBodyTo(dialog: Locator, position: 'top' | 'bottom'): Promise<void> {
    await dialog.evaluate((dialogElement, where) => {
        const scrollports = Array.from(dialogElement.querySelectorAll('*')).filter((element) => {
            const style = getComputedStyle(element);
            return style.overflowY === 'auto' || style.overflowY === 'scroll';
        });
        const scrollport =
            scrollports.find((element) => element.scrollHeight > element.clientHeight) ?? scrollports.at(0);
        if (!scrollport) {
            throw new Error('Export dialog scrollport not found');
        }
        scrollport.scrollTop = where === 'top' ? 0 : scrollport.scrollHeight;
    }, position);
    await settle(dialog.page());
}

/** Scrolls the body so that the control starts exactly where the visible part of the body ends. */
async function scrollJustBelowBody(control: Locator): Promise<void> {
    await control.evaluate((element) => {
        let scrollport = element.parentElement;
        while (scrollport !== null && !['auto', 'scroll'].includes(getComputedStyle(scrollport).overflowY)) {
            scrollport = scrollport.parentElement;
        }
        if (scrollport === null) {
            throw new Error('Export dialog scrollport not found');
        }
        scrollport.scrollTop += element.getBoundingClientRect().top - scrollport.getBoundingClientRect().bottom;
    });
    await settle(control.page());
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
        const fidelityHeading = textLeaf(dialogElement, 'Ingredients');
        const fidelity = fidelityHeading?.closest('section') ?? null;
        if (fidelity === null) {
            throw new Error('Ingredients section not found');
        }
        const fidelityGrid = textLeaf(fidelity, 'Sample rate')?.parentElement?.parentElement ?? null;
        if (fidelityGrid === null) {
            throw new Error('Settings grid not found');
        }
        const gridTemplateColumns = getComputedStyle(fidelityGrid).gridTemplateColumns;
        const gridColumnCount = gridTemplateColumns.split(/\s+/).filter((track) => track.length > 0).length;
        const rowElements = Array.from(fidelityGrid.children);
        const titleOf = (row: Element): string => (row.firstElementChild?.textContent ?? '').trim();
        const rows: RowMeasurement[] = rowElements.map((row) => {
            const name = row.firstElementChild;
            const control = row.lastElementChild;
            if (name === null || control === null) {
                throw new Error('A setting row is missing its name or its control');
            }
            return {
                title: titleOf(row),
                rect: rectOf(row),
                nameRect: rectOf(name),
                controlRect: rectOf(control),
                overflowX: row.scrollWidth > row.clientWidth + 1,
                overflowY: row.scrollHeight > row.clientHeight + 1,
                buttons: Array.from(row.querySelectorAll('button')).map((button) => ({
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
            const ownRow = rowElements.find((row) => row.contains(input)) ?? null;
            const ownRowRect = ownRow ? rectOf(ownRow) : null;
            const partsInsideRow =
                ownRowRect !== null &&
                parts.every((part) => {
                    const rectangle = rectOf(part);
                    return (
                        rectangle.left >= ownRowRect.left - tolerance &&
                        rectangle.right <= ownRowRect.right + tolerance &&
                        rectangle.top >= ownRowRect.top - tolerance &&
                        rectangle.bottom <= ownRowRect.bottom + tolerance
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
                unitInsideFieldAtRight:
                    unitRect !== null &&
                    unitRect.left >= (inputRect.left + inputRect.right) / 2 &&
                    unitRect.right <= inputRect.right + tolerance &&
                    unitRect.top >= inputRect.top - tolerance &&
                    unitRect.bottom <= inputRect.bottom + tolerance,
                rect: inputRect,
                rowTitle: ownRow ? titleOf(ownRow) : null,
                partsInsideRow,
                min: input.getAttribute('min'),
                max: input.getAttribute('max'),
                step: input.getAttribute('step'),
                value: input.value,
                type: input.getAttribute('type'),
            };
        });

        const clipping: ClippingMeasurement[] = [];
        for (const element of Array.from(fidelity.querySelectorAll('*'))) {
            // Screen-reader-only text is a one-pixel box by design.
            if (element.closest('.sr-only') !== null) {
                continue;
            }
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

        const rowsInsideFidelity = rowElements.every((row) => {
            const rowRectangle = rectOf(row);
            return (
                rowRectangle.left >= fidelityRect.left - tolerance &&
                rowRectangle.right <= fidelityRect.right + tolerance &&
                rowRectangle.top >= fidelityRect.top - tolerance &&
                rowRectangle.bottom <= fidelityRect.bottom + tolerance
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
            rows,
            fields,
            paragraphs: Array.from(fidelity.querySelectorAll('p')).map((paragraph) =>
                paragraph.textContent.replaceAll(/\s+/g, ' ').trim()
            ),
            rowsInsideFidelity,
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

function rowNamed(measurement: FidelityMeasurement, title: string): RowMeasurement {
    const row = measurement.rows.find((candidate) => candidate.title === title);
    if (!row) {
        throw new Error(`The ${title} row is missing: ${measurement.rows.map((row) => row.title).join(', ')}`);
    }
    return row;
}

function fieldNamed(measurement: FidelityMeasurement, label: string): FieldMeasurement {
    const field = measurement.fields.find(
        (candidate) => candidate.labels.some((fieldLabel) => fieldLabel.text === label) || candidate.ariaLabel === label
    );
    if (!field) {
        throw new Error(`The ${label} field is missing its visible label`);
    }
    return field;
}

function assertColumns(measurement: FidelityMeasurement, context: string): void {
    const left = measurement.rows.filter((row) => LEFT_COLUMN_NAMES.includes(row.title));
    const right = measurement.rows.filter((row) => !LEFT_COLUMN_NAMES.includes(row.title));
    for (const column of [left, right]) {
        const edges = column.map((row) => row.rect.left);
        expect
            .soft(Math.max(...edges) - Math.min(...edges), `${context}: each column of settings shares one edge`)
            .toBeLessThanOrEqual(GEOMETRY_TOLERANCE);
    }
    expect
        .soft(
            Math.min(...right.map((row) => row.rect.left)),
            `${context}: the second column starts after the first one ends`
        )
        .toBeGreaterThanOrEqual(Math.max(...left.map((row) => row.rect.right)) - GEOMETRY_TOLERANCE);
    for (const row of measurement.rows) {
        expect
            .soft(row.nameRect.right, `${context}: ${row.title} is named to the left of its control`)
            .toBeLessThanOrEqual(row.controlRect.left + GEOMETRY_TOLERANCE);
    }
}

function assertButtonsInside(row: RowMeasurement, context: string): void {
    for (const button of row.buttons) {
        expect
            .soft(button.rect.left, `${context}: ${button.label} does not overflow left`)
            .toBeGreaterThanOrEqual(row.rect.left - GEOMETRY_TOLERANCE);
        expect
            .soft(button.rect.right, `${context}: ${button.label} does not overflow right`)
            .toBeLessThanOrEqual(row.rect.right + GEOMETRY_TOLERANCE);
        expect
            .soft(button.rect.top, `${context}: ${button.label} does not overflow top`)
            .toBeGreaterThanOrEqual(row.rect.top - GEOMETRY_TOLERANCE);
        expect
            .soft(button.rect.bottom, `${context}: ${button.label} does not overflow bottom`)
            .toBeLessThanOrEqual(row.rect.bottom + GEOMETRY_TOLERANCE);
    }
}

function assertGeometry(
    measurement: FidelityMeasurement,
    context: string,
    viewport: Viewport,
    expectedRowOrder: readonly string[]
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
            measurement.rows.map((row) => row.title),
            `${context}: the settings keep their order`
        )
        .toEqual(expectedRowOrder);
    expect
        .soft(measurement.gridColumnCount, `${context}: the settings grid computes exactly two column tracks`)
        .toBe(2);
    assertColumns(measurement, context);
    expect
        .soft(
            Number.parseFloat(measurement.scrollport.scrollPaddingBottom),
            `${context}: the scrollport pins bottom focus clearance`
        )
        .toBeGreaterThan(0);

    const dither = rowNamed(measurement, 'Dither');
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
        assertButtonsInside(dither, `${context} Dither`);
    }
    expect.soft(measurement.rowsInsideFidelity, `${context}: the settings stay inside the section`).toBe(true);
    // dialog.scrollWidth is intentionally not asserted: the pre-existing header's
    // -1.5rem horizontal margins overhang by 24px and are clipped by overflow-hidden.
    expect
        .soft(measurement.overflow, `${context}: no horizontal overflow in the page, scrollport, or section`)
        .toMatchObject({
            pageX: false,
            scrollportX: false,
            fidelityX: false,
        });
    expect
        .soft(
            measurement.rows.filter((row) => row.overflowX || row.overflowY).map((row) => row.title),
            `${context}: no setting row overflows its own box`
        )
        .toEqual([]);
    expect.soft(measurement.clipping, `${context}: no text is clipped`).toEqual([]);
    expect
        .soft(measurement.scrollport.rect.bottom, `${context}: the scrollport ends at the footer boundary`)
        .toBeLessThanOrEqual(measurement.footerRect.top + GEOMETRY_TOLERANCE);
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
    expect.soft(field.unitInsideFieldAtRight, `${context}: the ${unit} unit stands inside the field`).toBe(true);
    expect.soft(field.type, `${context}: is a number input`).toBe('number');
    expect.soft(field.rowTitle, `${context}: lives in its own named row`).toBe(context);
    expect.soft(field.partsInsideRow, `${context}: field, label and unit stay inside the row`).toBe(true);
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
    expect.soft(ceiling.value, 'True peak ceiling default').toBe('-1.0');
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
    expect.soft(measurement.paragraphs.includes(AS_MIXED_COPY), 'R128: no longer shows the As mixed copy').toBe(false);
    expect.soft(target.min, 'Target loudness min').toBe('-70');
    expect.soft(target.max, 'Target loudness max').toBe('-1');
    expect.soft(target.step, 'Target loudness step').toBe('0.1');
    expect.soft(target.value, 'Target loudness default').toBe('-14.0');
    expect.soft(ceiling.value, 'True peak ceiling default').toBe('-1.0');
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
            assertGeometry(asMixed, `${context} As mixed`, viewport, AS_MIXED_ROW_ORDER);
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

            await page.setViewportSize({ width: viewport.width, height: SCROLLING_VIEWPORT_HEIGHT });
            await scrollBodyTo(dialog, 'top');
            const ceiling = dialog.getByRole('spinbutton', { name: 'True peak ceiling', exact: true });
            const lufsButton = dialog.getByRole('radio', { name: '−14 LUFS', exact: true });
            const ditherChoice = dialog
                .getByRole('radiogroup', { name: 'Dither', exact: true })
                .getByRole('radio', { checked: true });
            await scrollJustBelowBody(ceiling);
            await lufsButton.evaluate((element) => element.focus({ preventScroll: true }));
            await expect(lufsButton).toBeFocused();
            const beforeTab = await measureFidelity(dialog);
            const belowScrollport = fieldNamed(beforeTab, 'True peak ceiling');
            expect
                .soft(belowScrollport.rect.top, `${context}: the ceiling starts below the scrollport`)
                .toBeGreaterThanOrEqual(beforeTab.scrollport.rect.bottom - 1);

            await page.keyboard.press('Tab');
            await expect(ditherChoice).toBeFocused();
            await page.keyboard.press('Tab');
            await settle(page);
            await expect(ceiling).toBeFocused();
            const focused = await measureFidelity(dialog);
            assertFocusedFieldClear(
                fieldNamed(focused, 'True peak ceiling'),
                focused,
                `${context} As mixed True peak ceiling after Tab`
            );
            await page.setViewportSize(viewport);

            await lufsButton.click();
            const targetLoudness = dialog.getByRole('spinbutton', { name: 'Target loudness', exact: true });
            await expect(targetLoudness).toBeVisible();
            await scrollFidelityIntoView(dialog);
            const r128 = await measureFidelity(dialog);
            assertGeometry(r128, `${context} R128`, viewport, R128_ROW_ORDER);
            await assertR128State(dialog, r128);
            assertFooterIntersectionFree(r128, `${context} R128 at Fidelity`);

            await page.setViewportSize({ width: viewport.width, height: SCROLLING_VIEWPORT_HEIGHT });
            await lufsButton.evaluate((element) => element.focus());
            await expect(lufsButton).toBeFocused();
            await page.keyboard.press('Tab');
            await expect(ditherChoice).toBeFocused();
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
            await page.setViewportSize(viewport);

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
            await expect(mp3Checkbox).toBeChecked();
            await scrollFidelityIntoView(dialog);
            const mp3 = await measureFidelity(dialog);
            assertGeometry(mp3, `${context} MP3`, viewport, MP3_ROW_ORDER);
            await assertR128State(dialog, mp3);
            const mp3Quality = rowNamed(mp3, 'MP3 quality');
            expect
                .soft(
                    mp3Quality.buttons.map((button) => button.label),
                    `${context} MP3: MP3 quality offers its four bitrates`
                )
                .toEqual(MP3_BITRATE_BUTTONS);
            assertButtonsInside(mp3Quality, `${context} MP3`);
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

            // Without the target loudness row, MP3 quality must still start its own line in the first column.
            await dialog.getByRole('radio', { name: 'As mixed', exact: true }).click();
            await expect(targetLoudness).toHaveCount(0);
            await scrollFidelityIntoView(dialog);
            assertGeometry(await measureFidelity(dialog), `${context} MP3 As mixed`, viewport, MP3_AS_MIXED_ROW_ORDER);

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
