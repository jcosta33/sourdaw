/** A quotation whose words were masked: its quote marks around nothing but blanks. */
export const MASKED_QUOTATION = /["“‘']\s+["”’']/gu;

/** Whether the text holds a quotation whose words the masking hid. */
export function hasMaskedQuotation(text: string): boolean {
    return text.match(MASKED_QUOTATION) !== null;
}
