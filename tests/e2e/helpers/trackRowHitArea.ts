/** What a row's key takes the press over, shared by the specs of the track rows. */

import { type Locator } from '@playwright/test';

/**
 * A control's drawn box, and which points of the 24px square centred on it take the pointer: the first and
 * last pixel wholly inside it and its centre, both ways, as far up and down as the row allows below 25px. A pixel
 * the square's edge cuts through goes to whatever starts there, the next key or the resize edge. `insideRow` holds
 * that square against the row's sides, its top and its resize edge. A tooltip over the row is looked through.
 */
export async function hitArea(control: Locator) {
    return control.evaluate((element) => {
        const { left, right, top, bottom, width } = element.getBoundingClientRect();
        const header = element.closest('[data-track-menu-anchor]');
        const row = header?.getBoundingClientRect();
        const edge = header?.querySelector('[role="separator"]')?.getBoundingClientRect();
        const x = (left + right) / 2;
        const y = (top + bottom) / 2;
        const half = 12;
        // As high as the space above the resize edge; a folder row has none, only its border.
        const floor = edge?.top ?? (row?.bottom ?? bottom) - 1;
        const halfHigh = Math.min(24, floor - (row?.top ?? top)) / 2;
        const takesPointer = ([pointX, pointY]: number[]) =>
            element.contains(
                document
                    .elementsFromPoint(pointX, pointY)
                    .find((hit) => !hit.closest('[data-radix-popper-content-wrapper]')) ?? null
            );
        // Chrome rounds a hit point up to a whole pixel, in the app's own pixels whatever scales its frame.
        const reached = (centre: number, reach: number) => [
            Math.ceil(centre - reach),
            centre,
            Math.floor(centre + reach) - 1,
        ];
        const square = reached(x, half).flatMap((pointX) => reached(y, halfHigh).map((pointY) => [pointX, pointY]));
        const centreHit = takesPointer([x, y]);
        const pressAreaHit = square.every(takesPointer);
        const anyHit = square.some(takesPointer);
        const insideRow =
            row !== undefined &&
            x - half >= row.left - 0.5 &&
            x + half <= row.right + 0.5 &&
            y - halfHigh >= row.top - 0.5 &&
            y + halfHigh <= floor + 0.5;
        const name = element.closest('.track-row-name')?.getBoundingClientRect();
        const clippedByName = name !== undefined && (left < name.left - 0.5 || right > name.right + 0.5);
        const holder = element.closest('[data-rest]') ?? element;
        const opacity = [element, holder].map((drawn) => getComputedStyle(drawn).opacity);
        const holderWidth = holder.getBoundingClientRect().width;
        return {
            left,
            right,
            top,
            bottom,
            width,
            pressWidth: getComputedStyle(element, '::after').width,
            holderWidth,
            clippedByName,
            centreHit,
            pressAreaHit,
            anyHit,
            insideRow,
            opacity,
        };
    });
}
