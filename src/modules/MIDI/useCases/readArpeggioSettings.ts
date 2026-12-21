import { ARP_PATTERNS, ARP_RATES, type ArpeggioSettings } from '../transformers/arpeggioSteps';

/** The settings an `arpeggiate` request names, or null for an unknown pattern or rate. */
export function readArpeggioSettings(request: {
    pattern?: string;
    rate?: number;
    octaves?: number;
    gate?: number;
}): ArpeggioSettings | null {
    const pattern = ARP_PATTERNS.find((candidate) => candidate === (request.pattern ?? 'up'));
    const rate = ARP_RATES.find((candidate) => candidate === (request.rate ?? 16));
    if (pattern === undefined || rate === undefined) {
        return null;
    }
    return { pattern, rate, octaves: request.octaves ?? 1, gatePercent: request.gate ?? 80 };
}
