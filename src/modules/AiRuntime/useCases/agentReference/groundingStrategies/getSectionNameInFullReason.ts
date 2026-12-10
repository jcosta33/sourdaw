/** The refusal for a section label read to the clause end, quoting the label as the request states it. */
export function getSectionNameInFullReason(label: string): string {
    return `Provider value name does not match the section the request names in full: "${label}"`;
}
