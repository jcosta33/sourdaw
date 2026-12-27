import { ARP_PATTERNS, ARP_RATES, type ArpeggioSettings } from '../transformers/arpeggioSteps';

/** The settings an `arpeggiate` request names, or null for an unknown or out-of-range one. */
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
    const octaves = request.octaves ?? 1;
    const gatePercent = request.gate ?? 80;
    const octavesInRange = Number.isInteger(octaves) && octaves >= 1 && octaves <= 4;
    const gateInRange = Number.isFinite(gatePercent) && gatePercent >= 1 && gatePercent <= 100;
    if (!octavesInRange || !gateInRange) {
        return null;
    }
    return { pattern, rate, octaves, gatePercent };
}
