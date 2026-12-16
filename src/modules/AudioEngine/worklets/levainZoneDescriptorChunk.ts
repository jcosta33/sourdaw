import { LEVAIN_ZONE_DESCRIPTOR_CHUNK_SIZE } from '#/infra/audioWorklet/levainZoneDescriptorChunk';

import type { LevainZoneDescriptor } from '#/infra/audioWorklet/levainZoneDescriptorChunk';
import type { LevainInstance } from '../wasm/daw_dsp.js';

export function validateZoneDescriptorChunk(descriptors: LevainZoneDescriptor[], nextZone: number): void {
    if (
        !Array.isArray(descriptors) ||
        descriptors.length === 0 ||
        descriptors.length > LEVAIN_ZONE_DESCRIPTOR_CHUNK_SIZE
    ) {
        throw new Error('Invalid Levain zone descriptor chunk');
    }
    for (let index = 0; index < descriptors.length; index++) {
        const zone = descriptors[index];
        if (!zone || zone.zoneId !== nextZone + index) {
            throw new Error('Invalid Levain zone descriptor chunk');
        }
    }
}

export function registerZoneDescriptor(inst: LevainInstance, zone: LevainZoneDescriptor): void {
    const loopMode = (() => {
        if (zone.loopMode === 'forward') {
            return 1;
        }
        if (zone.loopMode === 'pingpong') {
            return 2;
        }
        return 0;
    })();
    inst.add_zone(
        zone.zoneId,
        zone.sampleId,
        zone.articulationId,
        zone.rootNote,
        zone.tuneCents ?? 0,
        zone.loKey,
        zone.hiKey,
        zone.loVel,
        zone.hiVel,
        zone.rrPos,
        zone.rrLen,
        zone.micId,
        !!zone.isRelease,
        loopMode,
        zone.loopStart,
        zone.loopEnd,
        zone.loopCrossfade,
        zone.gainDb,
        zone.attack,
        zone.decay,
        zone.sustain,
        zone.release
    );
}
