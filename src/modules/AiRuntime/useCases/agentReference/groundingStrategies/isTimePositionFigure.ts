import { KIND_NOUNS } from '../protectionObjectForms';
import { readUnitWord } from '../unitWords';

import { UNREAD_FIGURE_SHAPES } from './readUnreadFigures';
import { type RequestTimePhrase } from './requestTimePhrase';
import { ENDS_AFTER_TIME_PREPOSITION, STARTS_WITH_TIME_PREPOSITION } from './timePositionPrepositions';
import { withSingularForm } from './withSingularForm';

/** The units that count time, so a figure written in one is a time and no value of another command. */
const TIME_UNITS: ReadonlySet<string> = new Set(['beats', 'bars', 's']);

const NEXT_WORD = /^\s+([\p{L}]+)/u;

const TIME_SHAPES = UNREAD_FIGURE_SHAPES.filter(({ shape }) => shape === 'clock' || shape === 'position').map(
    ({ pattern }) => new RegExp(`^(?:${pattern.source})$`, 'u')
);

/**
 * Whether a figure is bare: a value unit ("-3 dB", "70%") or an object noun ("track 3", "the third track") beside
 * it makes it that command's own value or reference, never a time.
 */
function isBare(textAfter: string): boolean {
    const unit = readUnitWord(textAfter);
    if (unit !== null && !TIME_UNITS.has(unit.unit)) {
        return false;
    }
    const noun = NEXT_WORD.exec(textAfter)?.[1]?.toLowerCase();
    return noun === undefined || !withSingularForm(noun).some((form) => KIND_NOUNS.has(form));
}

/**
 * Whether an unread figure stands in a time position and is bare: right after a time preposition, "on" or "in", a
 * hedge, "the" and a number sign allowed between ("at 13", "at about 13", "at #13", "from the third", "on the
 * 13th"), or a clock or position shape ("1:30", "1.3.2"), with no value unit or object noun after it.
 * A command that declares no time phrases never reads such a figure, so it is the request's time, not that
 * command's value.
 */
export function isTimePositionFigure(prompt: string, figure: RequestTimePhrase): boolean {
    if (!isBare(prompt.slice(figure.end).normalize('NFKC'))) {
        return false;
    }
    const text = figure.text.normalize('NFKC');
    return (
        TIME_SHAPES.some((shape) => shape.test(text)) ||
        STARTS_WITH_TIME_PREPOSITION.test(text) ||
        ENDS_AFTER_TIME_PREPOSITION.test(prompt.slice(0, figure.start))
    );
}
