import { type Take } from '../../models/TakeLane';

export type SoundingRange = { startBeat: number; endBeat: number };

export type TakeRowProps = {
    take: Pick<Take, 'name' | 'startBeat' | 'endBeat'>;
    minBeat: number;
    maxBeat: number;
    sounding: SoundingRange | null;
    isActive: boolean;
    onPromote: () => void;
    onCreateRegion: (startBeat: number, endBeat: number) => void;
    promoteLabel?: string;
    selectedRegions?: SoundingRange[];
};
