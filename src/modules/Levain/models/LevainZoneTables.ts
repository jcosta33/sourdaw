/** One zone's place in the lookup tables, numbered as its `addZone` message is. */
export type LevainZoneSpan = {
    zoneId: number;
    articulationId: number;
    micId: number;
    loKey: number;
    hiKey: number;
    loVel: number;
    hiVel: number;
};

/** The LUT as interleaved (offset, count) words, and the arena of zone ids it indexes. */
export type LevainZoneTables = { lut: Uint32Array; arena: Uint32Array };

/**
 * Computes a bank's zone tables away from the render thread (in production, a
 * Worker running its own daw-dsp instance). Rejects when the build fails, and
 * at once on `signal`.
 */
export type LevainZoneTableBuilder = (
    request: { zones: readonly LevainZoneSpan[]; numArticulations: number; numMics: number },
    signal?: AbortSignal
) => Promise<LevainZoneTables>;
