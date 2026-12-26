import { LEVEL_CONTROL_WORDS, TRACK_KIND_NOUNS } from '../protectionObjectForms';

import { escapeRegExp } from '../../../transformers/escapeRegExp';
import { hasMaskedQuotation } from './hasMaskedQuotation';
import { hasUnreadMark } from './hasUnreadMark';
import { OWNED_OPENER_WORDS } from './ownedArgumentVocabulary';
import { withoutFigureMarks } from './withoutFigureMarks';

const OWNED_OPENER = `(?:(?:${Array.from(OWNED_OPENER_WORDS, escapeRegExp).join('|')})\\s+)*`;
const TRACK_KIND = `(?:${Array.from(TRACK_KIND_NOUNS, escapeRegExp).join('|')})`;
const LEVEL_CONTROL = `(?:${LEVEL_CONTROL_WORDS.map(escapeRegExp).join('|')})`;
const REFERENCED_PERCENT_LEVEL_CLAUSE = new RegExp(
    `^${OWNED_OPENER}set\\s+(?:the\\s+)?(?:${TRACK_KIND}\\s+)?□+(?:\\s+(?:the\\s+)?${LEVEL_CONTROL})?\\s+to\\s+\\p{N}+(?:\\.\\p{N}+)?\\s*(?:%|percent)(?:\\s+please)?$`,
    'iu'
);

/** Whether a masked segment states a referenced percent level (`set Vocals volume to 60%`). */
export function isReferencedPercentLevelClause(segment: string): boolean {
    return (
        !hasMaskedQuotation(segment) &&
        !hasUnreadMark(withoutFigureMarks(segment)) &&
        REFERENCED_PERCENT_LEVEL_CLAUSE.test(segment.trim())
    );
}
