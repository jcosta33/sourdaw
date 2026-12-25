const DIGIT_WORDS = 'zero|one|two|three|four|five|six|seven|eight|nine';
const UNIT_WORDS = 'one|two|three|four|five|six|seven|eight|nine';
const TEEN_WORDS = 'ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen';
const TENS_WORDS = 'twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety';

const TENS_OR_TEEN_OR_UNIT_SOURCE = `(?:(?:${TENS_WORDS})(?:[\\s-](?:${UNIT_WORDS}))?|${TEEN_WORDS}|${UNIT_WORDS})`;

export const WORDED_INTEGER_SOURCE = `(?:one\\s+hundred(?:\\s+and\\s+${TENS_OR_TEEN_OR_UNIT_SOURCE})?|${TENS_OR_TEEN_OR_UNIT_SOURCE}|zero)`;

export const WORDED_NUMBER_SOURCE = `(?:${WORDED_INTEGER_SOURCE}(?:\\s+point\\s+(?:${DIGIT_WORDS})(?:\\s+(?:${DIGIT_WORDS}))*)?)`;

export const LEVEL_UNIT_SOURCE = '(?:percentage\\s+points?|per[\\s-]?cent|pct|%|decibels?|d\\s?b)';

export const SIGNED_LEVEL_BOUND_SOURCE = `(?:minus\\s+|[+-])?(?:${WORDED_NUMBER_SOURCE}|\\d+(?:\\.\\d+)?)(?:\\s*${LEVEL_UNIT_SOURCE})?`;
