/** How a chord's name reads on screen, and which form of it a chip shows, so a name is never cut. */

import { formatChordName } from '#/modules/MIDI/useCases';
import { getNoteNames } from '#/utils/noteNames';
import { canvasFont } from '#/utils/UI/canvasFont';

import { type ChordQuality, type ChordTrackEvent } from './chordTrackModel';
/** A character's rough advance at that size, for where there is no canvas to measure with. */
const ESTIMATED_CHARACTER_WIDTH = 6.5;

/** Minor chords read in their short form, on screen and to a screen reader. Stored names and exports keep the long one. */
const DISPLAY_SUFFIXES: Partial<Record<ChordQuality, string>> = {
    minor: 'm',
    min7: 'm7',
    min6: 'm6',
    min9: 'm9',
};

/** Short symbols, so a narrow chip does not read as a plain major chord; the other qualities have none. */
const SHORT_SUFFIXES: Partial<Record<ChordQuality, string>> = {
    dim: '°',
    dim7: '°7',
    aug: '+',
    aug7: '+7',
    maj7: 'M7',
    sus4: 'sus',
};

/** The name shown for a chord on `rootName`. A major chord is its root alone. */
export function getChordDisplayName(rootName: string, quality: ChordQuality): string {
    if (quality === 'major') {
        return rootName;
    }
    return `${rootName}${DISPLAY_SUFFIXES[quality] ?? quality}`;
}

/** Shown names write the flat sign; stored names and exports keep the letter "b". A "B" root is a capital. */
const withFlatSign = (rootName: string): string => rootName.replace('b', '♭');

/** The twelve roots as shown, from C upwards. */
export function getShownRootNames(useFlats = false): string[] {
    return getNoteNames(useFlats).map(withFlatSign);
}

export function getShownRootName(event: ChordTrackEvent, useFlats = false): string {
    return withFlatSign(formatChordName({ ...event, quality: 'major' }, useFlats));
}

/** A chord's whole shown name, which its accessible names and announcements start with. */
export function getChordEventName(event: ChordTrackEvent, useFlats = false): string {
    return getChordDisplayName(getShownRootName(event, useFlats), event.quality);
}

type ChordNameParts = {
    rootName: string;
    quality: ChordQuality;
};

/** The whole name, else its short symbol, else nothing. */
export function fitChordLabel(
    { rootName, quality }: ChordNameParts,
    innerWidth: number,
    measure: (text: string) => number
): string {
    const forms = [getChordDisplayName(rootName, quality)];
    const suffix = SHORT_SUFFIXES[quality];
    if (suffix !== undefined) {
        forms.push(`${rootName}${suffix}`);
    }
    return forms.find((form) => measure(form) <= innerWidth) ?? '';
}

/** Undefined until first use; null where the platform has no 2d canvas. */
let measuringContext: CanvasRenderingContext2D | null | undefined;
/** A name is measured once, however often its chip redraws, until a font finishes loading. */
const measuredWidths = new Map<string, number>();
let measuredFontRevision = 0;

export function measureChordLabel(text: string, fontRevision: number): number {
    if (fontRevision !== measuredFontRevision) {
        measuredWidths.clear();
        measuredFontRevision = fontRevision;
    }
    // Measured in the face, size and weight the chip draws, so a name that measures as fitting is not cut.
    const font = canvasFont({ family: 'sans', sizePx: 11 });
    const key = `${font}|${text}`;
    const known = measuredWidths.get(key);
    if (known !== undefined) {
        return known;
    }
    if (measuringContext === undefined) {
        measuringContext = document.createElement('canvas').getContext('2d');
    }
    if (!measuringContext) {
        return text.length * ESTIMATED_CHARACTER_WIDTH;
    }
    measuringContext.font = font;
    const { width } = measuringContext.measureText(text);
    measuredWidths.set(key, width);
    return width;
}
