import { type CrustStreamingPreset } from '../../models/CrustPatch';

// `satisfies` ties every row's `id` to the model's CrustStreamingPreset union at
// compile time while preserving the literal `as const` types the menu relies on.
// Adding a preset to the union without a row here (or vice versa) is a type error,
// so the two definitions of the streaming-preset set can no longer drift.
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

// Exhaustiveness in the other direction: a union member with no row here makes
// `missingPreset` resolve to the missing literal instead of `never`, a type
// error — so the union and the data table stay in lockstep both ways.
type MissingStreamingPreset = Exclude<CrustStreamingPreset, StreamingPreset['id']>;
const _assertAllPresetsPresent: MissingStreamingPreset extends never ? true : never = true;
void _assertAllPresetsPresent;

export const STREAMING_PRESET_GROUPS = [...new Set(STREAMING_PRESETS.map((preset) => preset.group))].map((group) => ({
    group,
    presets: STREAMING_PRESETS.filter((preset) => preset.group === group),
}));

export function getLufsTarget(presetId: string): number | null {
    // 'custom' has no fixed loudness goal: the panel skips its ceiling write and
    // labels it "Custom", so the target tile, penalty math, and waveform target
    // line must also treat it as "no target" (null) rather than the −14 LUFS the
    // menu lists only as a starting suggestion.
    if (presetId === 'custom') {
        return null;
    }

    const preset = STREAMING_PRESETS.find((entry) => entry.id === presetId);
    if (preset) {
        return preset.lufsTarget;
    }

    return null;
}

export function getStreamingPresetLabel(presetId: string): string {
    const preset = STREAMING_PRESETS.find((entry) => entry.id === presetId);
    if (preset) {
        return preset.label;
    }

    return 'Custom';
}
