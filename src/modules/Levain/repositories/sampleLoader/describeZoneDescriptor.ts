import type { LevainZoneDescriptor } from '#/infra/audioWorklet/levainZoneDescriptorChunk';
import type { DecodedBank, DecodedBankZone } from './createDecodedBankResource';

type DescribeZoneDescriptorInput = {
    bank: DecodedBank;
    sampleIdMap: ReadonlyMap<string, number>;
    bankZone: DecodedBankZone;
    zoneId: number;
};

export function describeZoneDescriptor({
    bank,
    sampleIdMap,
    bankZone,
    zoneId,
}: DescribeZoneDescriptorInput): LevainZoneDescriptor {
    const { zone, articulationId } = bankZone;
    const sampleId = sampleIdMap.get(zone.file);
    if (sampleId === undefined) {
        throw new Error(`Decoded Levain bank ${bank.instrumentId}@${bank.version} has no id for ${zone.file}`);
    }
    const decoded = bank.samples.get(zone.file);
    if (!decoded) {
        throw new Error(`Decoded Levain bank ${bank.instrumentId}@${bank.version} is missing ${zone.file}`);
    }

    let loopMode: 'none' | 'forward' | 'pingpong' = 'none';
    let loopStart = 0;
    let loopEnd = 0;
    let loopCrossfade = 0;
    if (zone.loop.mode !== 'none') {
        loopMode = zone.loop.mode;
        loopStart = zone.loop.startFrame;
        loopEnd = zone.loop.endFrame === 'sample-end' ? decoded.frameCount : zone.loop.endFrame;
        loopCrossfade = zone.loop.crossfadeFrames;
    }
    return {
        zoneId,
        sampleId,
        articulationId,
        rootNote: zone.rootNote,
        loKey: zone.loKey,
        hiKey: zone.hiKey,
        loVel: zone.loVel,
        hiVel: zone.hiVel,
        rrPos: zone.rrPos,
        rrLen: zone.rrLen,
        micId: zone.micId,
        isRelease: zone.isRelease,
        loopMode,
        loopStart,
        loopEnd,
        loopCrossfade,
        gainDb: zone.gainDb,
        attack: zone.attack,
        decay: zone.decay,
        sustain: zone.sustain,
        release: zone.release,
    };
}
