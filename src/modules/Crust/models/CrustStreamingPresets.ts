import { DEFAULT_CRUST_PATCH, type CrustStreamingPreset } from './CrustPatch';

export const STREAMING_PRESETS = [
    { id: 'spotify', label: 'Spotify / Apple Music', lufsTarget: -14, tpCeiling: -1.0, group: 'Streaming' },
    { id: 'youtube', label: 'YouTube', lufsTarget: -14, tpCeiling: -1.0, group: 'Streaming' },
    { id: 'tidal', label: 'Tidal', lufsTarget: -14, tpCeiling: -1.0, group: 'Streaming' },
    { id: 'amazon', label: 'Amazon Music', lufsTarget: -14, tpCeiling: -2.0, group: 'Streaming' },
    { id: 'ebu_r128', label: 'EBU R128', lufsTarget: -23, tpCeiling: -1.0, group: 'Broadcast' },
    { id: 'atsc_a85', label: 'ATSC A/85 (US TV)', lufsTarget: -24, tpCeiling: -2.0, group: 'Broadcast' },
    { id: 'cd_master', label: 'CD Master', lufsTarget: -9, tpCeiling: -0.1, group: 'Music' },
    { id: 'club_dance', label: 'Club / Dance', lufsTarget: -8, tpCeiling: -0.3, group: 'Music' },
    { id: 'hifi', label: 'Hi-Fi Streaming', lufsTarget: -12, tpCeiling: -1.0, group: 'Music' },
    { id: 'custom', label: 'Custom…', lufsTarget: -14, tpCeiling: -1.0, group: 'Custom' },
] as const satisfies readonly {
    id: CrustStreamingPreset;
    label: string;
    lufsTarget: number;
    tpCeiling: number;
    group: string;
}[];

export type StreamingPreset = (typeof STREAMING_PRESETS)[number];

type MissingStreamingPreset = Exclude<CrustStreamingPreset, StreamingPreset['id']>;
const allStreamingPresetsPresent: MissingStreamingPreset extends never ? true : never = true;
void allStreamingPresetsPresent;

export function getCrustStreamingPresetCeiling(presetId: CrustStreamingPreset, current: number | null): number | null {
    const target = STREAMING_PRESETS.find((candidate) => candidate.id === presetId);
    if (!target) {
        throw new TypeError('Crust loudness target is not recognized');
    }
    if (presetId === 'custom' || target.tpCeiling === (current ?? DEFAULT_CRUST_PATCH.ceiling)) {
        return current;
    }
    return target.tpCeiling;
}
