/** A number as it is read, with a true minus sign in place of the hyphen. */
export const withMinusSign = (shown: number | string): string => String(shown).replaceAll('-', '−');
