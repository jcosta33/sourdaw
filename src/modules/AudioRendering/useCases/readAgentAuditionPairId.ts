/** The identity of a kept pair: an excerpt depends on both of its renders, so neither address alone names it. */
export function readAgentAuditionPairId(baselineAddress: string, previewAddress: string): string {
    return JSON.stringify([baselineAddress, previewAddress]);
}
