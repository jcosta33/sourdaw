import { STREAMING_PRESETS } from '../../models/CrustStreamingPresets';

export { STREAMING_PRESETS } from '../../models/CrustStreamingPresets';
export type { StreamingPreset } from '../../models/CrustStreamingPresets';

export const STREAMING_PRESET_GROUPS = Array.from(new Set(STREAMING_PRESETS.map((preset) => preset.group))).map(
    (group) => ({
        group,
        presets: STREAMING_PRESETS.filter((preset) => preset.group === group),
    })
);

export function getLufsTarget(presetId: string): number | null {
    // 'custom' has no fixed loudness goal: the panel skips its ceiling write and
    // labels it "Custom", so the target tile, penalty math, and waveform target
    // line must also treat it as "no target" (null) rather than the −14 LUFS its
    // row carries.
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
