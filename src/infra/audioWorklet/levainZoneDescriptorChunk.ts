export const LEVAIN_ZONE_DESCRIPTOR_CHUNK_SIZE = 64;

export type LevainZoneDescriptor = {
    zoneId: number;
    sampleId: number;
    articulationId: number;
    rootNote: number;
    /**
     * Fine tuning against `rootNote`, in cents. Optional because no bank
     * format authors it yet; the DSP zone carries the field either way, so a
     * bank that starts authoring one only has to send it.
     */
    tuneCents?: number;
    loKey: number;
    hiKey: number;
    loVel: number;
    hiVel: number;
    rrPos: number;
    rrLen: number;
    micId: number;
    isRelease?: boolean;
    loopMode?: string;
    loopStart: number;
    loopEnd: number;
    loopCrossfade: number;
    gainDb: number;
    attack: number;
    decay: number;
    sustain: number;
    release: number;
};
