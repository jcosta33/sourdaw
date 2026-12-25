/**
 * Shared protection verb vocabulary for the protection readers. Zero imports so every reader
 * can share one source without circular dependencies.
 */
export const CORE_PROTECTION_VERB = String.raw`(?:leave|leaving|keep|keeping|preserve|preserving|retain|retaining)`;
export const EXTENDED_PROTECTION_VERB = String.raw`(?:hold|holding|maintain|maintaining|protect|protecting)`;
export const ALL_PROTECTION_VERB = String.raw`(?:leave|leaving|keep|keeping|preserve|preserving|retain|retaining|hold|holding|maintain|maintaining|protect|protecting)`;
export const FINITE_PROTECTION_VERB = String.raw`(?:leave|keep|preserve|retain|hold|maintain|protect)`;
export const GERUND_PROTECTION_VERB = String.raw`(?:leaving|keeping|preserving|retaining|holding|maintaining|protecting)`;
export const PLAIN_PROTECTION_VERB = String.raw`(?:protect|protecting|preserve|preserving)`;
export const CLOSED_EXTENDED_PROTECTION_VERB = String.raw`(?:maintain|maintaining|hold|holding)`;

/**
 * The courtesy words a request opens with ahead of its verb, any number in any order, joined by any
 * run of whitespace and punctuation, and nothing else.
 */
export const courtesyWords = String.raw`(?:please|can\s+you|could\s+you|would\s+you|just|now|ok|okay|actually|also|hi|hey|hello|thanks|thank\s+you|kindly|sorry)`;

/** A protection verb where it opens a clause, with only courtesy words between. */
export const PROTECTION_CLAUSE_OPENING = String.raw`(?<=(?:^|[.!?;:,\n([{—&]|(?<=\s)[-–]|(?<![\p{L}\p{N}'’-])(?:and|but|then|so|plus|while|whilst))\s*(?:${courtesyWords}(?![\p{L}\p{N}'])\s*)*)`;
