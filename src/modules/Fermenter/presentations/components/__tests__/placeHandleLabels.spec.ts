import { describe, expect, it } from 'vitest';

import { HANDLE_LABEL, placeHandleLabels } from '../placeHandleLabels';

type Rect = ReturnType<typeof placeHandleLabels>[number];
type Point = { x: number; y: number };

/** The smallest plot the panel shows: a window 320 wide, and the picture at its least height. */
const BOX = { width: 280, height: 72 };

const meet = (a: Rect, b: Rect): boolean =>
    a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

/** Whatever the names run into or out of. */
function faults(dots: readonly Point[]): string[] {
    const names = placeHandleLabels(dots, BOX);
    const marks = dots.map(({ x, y }) => ({ left: x - 4, top: y - 4, width: 8, height: 8 }));

    return names.flatMap((name, at) => {
        const found: string[] = [];
        if (
            name.left < 0 ||
            name.top < 0 ||
            name.left + name.width > BOX.width ||
            name.top + name.height > BOX.height
        ) {
            found.push(`name ${at} leaves the plot`);
        }
        if (names.some((other, otherAt) => otherAt !== at && meet(name, other))) {
            found.push(`name ${at} covers a name`);
        }
        if (marks.some((mark) => meet(name, mark))) {
            found.push(`name ${at} covers a dot`);
        }
        return found;
    });
}

describe('placeHandleLabels', () => {
    it('stands a lone name right of its dot, level with it', () => {
        expect(placeHandleLabels([{ x: 100, y: 36 }], BOX)).toEqual([{ left: 106, top: 29, ...HANDLE_LABEL }]);
    });

    it.each([
        ['on one point', [140, 36], [140, 36], [140, 36]],
        ['on one point in the top left corner', [4, 0], [4, 0], [4, 0]],
        ['on one point in the bottom right corner', [276, 72], [276, 72], [276, 72]],
        ['close together across', [100, 36], [112, 36], [124, 36]],
        ['close together up and down', [100, 20], [100, 34], [100, 48]],
        ['two on the right edge', [276, 36], [276, 36], [200, 36]],
    ])('covers neither a name nor a dot with the dots %s', (_case, ...points) => {
        const dots = points.map((point) => ({ x: point[0]!, y: point[1]! }));

        expect(faults(dots)).toEqual([]);
    });
});
