import { NAME_END_WORDS } from './nameEndWords';
import { REASON_OPENER_WORDS } from './reasonOpenerWords';

/** Where a stated reason opens after a marker or section name, so the reason is never read as part of the name. */
export const RATIONALE_BOUNDARY_PATTERN = new RegExp(
    String.raw`\s+(?=(?:${[...REASON_OPENER_WORDS, ...NAME_END_WORDS].join('|')})\b)`,
    'iu'
);
