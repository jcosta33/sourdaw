import("stdfaust.lib");
cs = library("sourdaw-current-sound.lib");
width = hslider("width", 100, 0, 200, 1) / 100.0;
mono_freq = hslider("mono_bass", 0, 0, 500, 1);
// 1 (default): 4th-order Linkwitz-Riley split. 0: the first-order split saved projects were mixed with.
steep = hslider("mono_bass_steep", 1, 0, 1, 1);
mid(l, r) = (l + r) * 0.5;
side(l, r) = (l - r) * 0.5;
// M/S stereo widener with a high-pass crossover on the side signal for mono bass.
// When mono_freq > 0, the side channel is high-passed at mono_freq, collapsing bass below it to mono
// while preserving higher-frequency stereo width. The steep split is two cascaded 2nd-order Butterworth
// high-passes (Linkwitz-Riley 4: -6 dB at the crossover, 24 dB/oct, no gain above unity); the legacy
// split is one first-order high-pass (-3 dB at the crossover, 6 dB/oct).
// When mono_freq == 0, the side signal passes through unmodified (exact identity at width 100).
process(l, r) = m + s * width, m - s * width
with {
    m = mid(l, r);
    s_raw = side(l, r);
    f = max(1.0, mono_freq);
    steep_side = s_raw : cs.highpass(2, f) : cs.highpass(2, f);
    legacy_side = s_raw : cs.highpass(1, f);
    // Both splits always run and a toggle glides between them, so switching mid-playback does not click.
    // A switch held at 0 keeps the blend at exactly 0, so the legacy split is reproduced sample for sample.
    blend = steep : si.smoo;
    split_side = steep_side * blend + legacy_side * (1.0 - blend);
    s = ba.if(mono_freq > 0, split_side, s_raw);
};
