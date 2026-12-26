/** Which form of a chord name a block shows, so a name is never cut mid-word. */

import { canvasFont } from '#/utils/UI/canvasFont';

import { type ChordQuality } from './chordTrackModel';

/** The block label's on-screen size, as its `text-[11px]` class draws it. */
const LABEL_SIZE_PX = 11;
/** A character's rough advance at that size, for where there is no canvas to measure with. */
const ESTIMATED_CHARACTER_WIDTH = 6.5;

/** Short symbols, so a narrow block does not read as a plain major chord; the other qualities have none. */
const SHORT_SUFFIXES: Partial<Record<ChordQuality, string>> = {
    minor: 'm',
    dim: '°',
    dim7: '°7',
    aug: '+',
    aug7: '+7',
    maj7: 'M7',
    sus4: 'sus',
    min7: 'm7',
    min6: 'm6',
    min9: 'm9',
};

type ChordNameParts = {
    fullName: string;
    rootName: string;
    quality: ChordQuality;
};

/** A bare root names a major chord, so any other chord is cut to "root…" or left blank. */
export function fitChordLabel(
    { fullName, rootName, quality }: ChordNameParts,
    innerWidth: number,
    measure: (text: string) => number
): string {
    const forms = [fullName];
    const suffix = SHORT_SUFFIXES[quality];
    if (suffix !== undefined) {
        forms.push(`${rootName}${suffix}`);
    }
    if (quality !== 'major') {
        forms.push(`${rootName}…`);
    }
    return forms.find((form) => measure(form) <= innerWidth) ?? '';
}

/** Undefined until first use; null where the platform has no 2d canvas. */
let measuringContext: CanvasRenderingContext2D | null | undefined;
/** A name is measured once per font revision, however often its block redraws. */
const measuredWidths = new Map<string, number>();
let measuredRevision = 0;

/** `fontRevision` is `useFontRevision`'s count: a width taken before a font arrived is not the label's. */
export function measureChordLabel(text: string, fontRevision: number): number {
    if (fontRevision !== measuredRevision) {
        measuredWidths.clear();
        measuredRevision = fontRevision;
    }
    const known = measuredWidths.get(text);
    if (known !== undefined) {
        return known;
    }
    if (measuringContext === undefined) {
        measuringContext = document.createElement('canvas').getContext('2d');
    }
    if (!measuringContext) {
        return text.length * ESTIMATED_CHARACTER_WIDTH;
    }
    measuringContext.font = canvasFont({ family: 'sans', sizePx: LABEL_SIZE_PX });
    const { width } = measuringContext.measureText(text);
    measuredWidths.set(text, width);
    return width;
}
