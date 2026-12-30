import { type CSSProperties } from 'react';

import { resolvePadColor } from '#/utils/UI/padColors';

type PadColorStyle = CSSProperties & { '--pad': string };

/** For an element with the `pad-tint` class, which derives the drawn colours from `--pad`. */
export function padColorStyle(color: string): PadColorStyle {
    return { '--pad': resolvePadColor(color) };
}
