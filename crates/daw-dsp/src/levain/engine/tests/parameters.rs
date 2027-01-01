use super::support::*;

fn render_expressive_note(expression: Option<(f32, f32, f32)>) -> Vec<f32> {
    let mut engine = engine_with_sawtooth_zone();
    engine.note_on(60, 100);
    if let Some((bend, pressure, slide)) = expression {
        engine.note_expression(60, 0, bend, pressure, slide);
    }
    render(&mut engine, 24)
}

fn high_band_rms(samples: &[f32]) -> f32 {
    let differences: Vec<f32> = samples.windows(2).map(|pair| pair[1] - pair[0]).collect();
    rms(&differences)
}

// ── Macro-mapped Tone / Attack / Release ───────────────────────────────

/// The share of the rendered energy sitting in the high band. The
/// first-difference RMS is an HF-weighted measure, and dividing by the
/// broadband RMS takes the *level* back out of it — so this number moves
/// only when the spectral balance moves. A tilt that merely made the
/// instrument louder or quieter would leave it exactly where it was, which
/// is what makes it a claim about tone rather than about gain.
fn brightness(samples: &[f32]) -> f32 {
    high_band_rms(samples) / rms(samples)
}

fn render_with_tone(tone: Option<f32>) -> Vec<f32> {
    let mut engine = engine_with_sawtooth_zone();
    if let Some(value) = tone {
        engine.set_param("tone", value);
    }
    engine.note_on(60, 100);
    render(&mut engine, 24)
}

/// The envelope tests play two octaves above the zone's root key, so the
/// 200 Hz sawtooth runs at 800 Hz and one cycle is exactly 60 frames. That
/// is the window the amplitude is measured over: a whole cycle, so each
/// window's peak is the true amplitude at that instant rather than wherever
/// the waveform happened to be sitting, and short enough (1.25 ms) that a
/// 12 ms rise is still resolved to a tenth of itself.
const ENVELOPE_NOTE: u8 = 84;
const ENVELOPE_WINDOW: usize = 60;
/// Two octaves up runs the sample at 4x, and the longest fall these tests
/// measure is a 0.1 s release stretched fourfold and followed to a tenth
/// of its held level — about 0.92 s, or 177 k sample frames. An exact
/// multiple of `PERIOD_FRAMES` so the loop stays click-free while held.
const ENVELOPE_SAMPLE_FRAMES: u32 = 240 * 833;

fn window_peaks(samples: &[f32]) -> Vec<f32> {
    samples
        .as_chunks::<ENVELOPE_WINDOW>()
        .0
        .iter()
        .map(|window| {
            window
                .iter()
                .fold(0.0_f32, |acc, value| acc.max(value.abs()))
        })
        .collect()
}

/// Seconds from note-on until the amplitude first reaches 90% of the level
/// the note settles at — the envelope's measured rise time.
fn rise_seconds(samples: &[f32]) -> f32 {
    let peaks = window_peaks(samples);
    let settled = peaks.iter().copied().fold(0.0_f32, f32::max);
    let index = peaks
        .iter()
        .position(|peak| *peak >= settled * 0.9)
        .expect("the note never reached its settled level");
    index as f32 * ENVELOPE_WINDOW as f32 / SAMPLE_RATE
}

/// Seconds from note-off until the amplitude falls to a tenth of the level
/// it was holding — the envelope's measured fall time.
fn fall_seconds(samples: &[f32]) -> f32 {
    let peaks = window_peaks(samples);
    let held = peaks[0];
    let index = peaks
        .iter()
        .position(|peak| *peak <= held * 0.1)
        .expect("the note never fell to a tenth of its held level");
    index as f32 * ENVELOPE_WINDOW as f32 / SAMPLE_RATE
}

fn render_attack(attack: Option<f32>) -> Vec<f32> {
    let mut engine = engine_with_sawtooth_envelope(
        8,
        AdsrParams {
            attack: 0.05,
            decay: 0.001,
            sustain: 1.0,
            release: 0.2,
        },
        ENVELOPE_SAMPLE_FRAMES,
    );
    if let Some(value) = attack {
        engine.set_param("attack", value);
    }
    engine.note_on(ENVELOPE_NOTE, 100);
    render(&mut engine, 96)
}

fn render_release(release: Option<f32>) -> Vec<f32> {
    let mut engine = engine_with_sawtooth_envelope(
        8,
        AdsrParams {
            attack: 0.001,
            decay: 0.001,
            sustain: 1.0,
            release: 0.1,
        },
        ENVELOPE_SAMPLE_FRAMES,
    );
    if let Some(value) = release {
        engine.set_param("release", value);
    }
    engine.note_on(ENVELOPE_NOTE, 100);
    render(&mut engine, 8);
    engine.note_off(ENVELOPE_NOTE);
    render(&mut engine, 400)
}

#[test]
fn per_note_articulation_overrides_mutable_device_selection_at_voice_allocation() {
    let mut engine = engine_with_sawtooth_zone();
    engine.set_param("current_articulation", 8.0);

    engine.note_on_with_channel_and_articulation(60, 100, 3, 0);

    let voice = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active)
        .expect("the explicitly supported articulation should allocate a voice");
    assert_eq!(voice.articulation, 0);
    assert_eq!(voice.channel, 3);
}

#[test]
fn the_tone_macro_tilts_the_spectrum_and_is_bit_identical_at_centre() {
    let baseline = render_with_tone(None);
    let centre = render_with_tone(Some(0.5));
    let bright = render_with_tone(Some(1.0));
    let dark = render_with_tone(Some(0.0));

    assert_eq!(
        centre, baseline,
        "a centred Tone macro is the patch's own voicing and must render bit-identically"
    );

    let flat = brightness(&baseline[1024..]);
    let raised = brightness(&bright[1024..]);
    let lowered = brightness(&dark[1024..]);

    assert!(
        raised > flat * 1.2,
        "Tone at its bright extreme must shift energy towards the high band: {flat} -> {raised}"
    );
    assert!(
        lowered < flat * 0.8,
        "Tone at its dark extreme must shift energy away from the high band: {flat} -> {lowered}"
    );
}

#[test]
fn the_attack_macro_scales_the_patch_envelope_rise_time() {
    let baseline = render_attack(None);
    let centre = render_attack(Some(0.5));
    let slow = render_attack(Some(1.0));
    let fast = render_attack(Some(0.0));

    assert_eq!(
        centre, baseline,
        "a centred Attack macro must leave the patch's own envelope untouched"
    );

    let patch = rise_seconds(&baseline);
    let slowed = rise_seconds(&slow);
    let quickened = rise_seconds(&fast);

    assert!(
        (3.6..=4.4).contains(&(slowed / patch)),
        "Attack at its slow extreme must stretch the patch's 45 ms rise about fourfold, \
         got {patch} s -> {slowed} s"
    );
    assert!(
        (0.20..=0.30).contains(&(quickened / patch)),
        "Attack at its fast extreme must shorten the patch's 45 ms rise to about a quarter, \
         got {patch} s -> {quickened} s"
    );
}

#[test]
fn the_release_macro_scales_the_patch_envelope_fall_time() {
    let baseline = render_release(None);
    let centre = render_release(Some(0.5));
    let long = render_release(Some(1.0));
    let short = render_release(Some(0.0));

    assert_eq!(
        centre, baseline,
        "a centred Release macro must leave the patch's own envelope untouched"
    );

    let patch = fall_seconds(&baseline);
    let lengthened = fall_seconds(&long);
    let shortened = fall_seconds(&short);

    assert!(
        (3.6..=4.4).contains(&(lengthened / patch)),
        "Release at its long extreme must stretch the patch's fall about fourfold, \
         got {patch} s -> {lengthened} s"
    );
    assert!(
        (0.20..=0.30).contains(&(shortened / patch)),
        "Release at its short extreme must shorten the patch's fall to about a quarter, \
         got {patch} s -> {shortened} s"
    );
}

#[test]
fn the_release_macro_reaches_a_note_that_is_already_held() {
    // Note first, macro second — the order a player produces by holding a
    // chord and then reaching for the knob. A scaling that only landed at
    // trigger time would leave this chord on the patch's own release.
    let mut engine = engine_with_sawtooth_envelope(
        8,
        AdsrParams {
            attack: 0.001,
            decay: 0.001,
            sustain: 1.0,
            release: 0.1,
        },
        ENVELOPE_SAMPLE_FRAMES,
    );
    engine.note_on(ENVELOPE_NOTE, 100);
    render(&mut engine, 8);
    engine.set_param("release", 1.0);
    engine.note_off(ENVELOPE_NOTE);
    let held_through = render(&mut engine, 400);

    let patch = fall_seconds(&render_release(None));
    let lengthened = fall_seconds(&held_through);

    assert!(
        (3.6..=4.4).contains(&(lengthened / patch)),
        "a Release macro moved while the note was sounding must stretch that \
         note's fall, got {patch} s -> {lengthened} s"
    );
}

// ── MPE per-note expression (audit MD-2) ───────────────────────────────

#[test]
fn per_note_pitch_bend_repitches_sample_playback() {
    let plain = render_expressive_note(None);
    let bent = render_expressive_note(Some((12.0, 0.0, 0.0)));

    let ratio = zero_crossings(&bent[1024..]) as f32 / zero_crossings(&plain[1024..]) as f32;
    assert!(
        (1.8..=2.2).contains(&ratio),
        "a +12 st per-note bend must double sample playback rate, got {ratio}x"
    );
}

#[test]
fn per_note_pressure_raises_the_rendered_level() {
    let plain = render_expressive_note(None);
    let pressed = render_expressive_note(Some((0.0, 1.0, 0.0)));

    let ratio = rms(&pressed[2048..]) / rms(&plain[2048..]);
    assert!(
        (1.8..=2.1).contains(&ratio),
        "full pressure must roughly double the voice gain, got {ratio}x"
    );
}

#[test]
fn per_note_slide_tilts_the_voice_spectrum() {
    let neutral = render_expressive_note(None);
    let bright = render_expressive_note(Some((0.0, 0.0, 1.0)));
    let dark = render_expressive_note(Some((0.0, 0.0, -1.0)));

    let neutral_high = high_band_rms(&neutral[1024..]);
    let bright_high = high_band_rms(&bright[1024..]);
    let dark_high = high_band_rms(&dark[1024..]);

    assert!(
        bright_high > neutral_high * 1.2,
        "positive slide must brighten the voice: {neutral_high} -> {bright_high}"
    );
    assert!(
        dark_high < neutral_high * 0.8,
        "negative slide must darken the voice: {neutral_high} -> {dark_high}"
    );
}

#[test]
fn per_note_expression_only_reaches_the_addressed_note() {
    let mut engine = engine_with_sawtooth_zone();
    engine.note_on(60, 100);
    engine.note_on(67, 100);
    // Address a note that is not sounding — nothing may change.
    engine.note_expression(72, 0, 12.0, 1.0, 1.0);
    let untouched = render(&mut engine, 24);

    let mut reference = engine_with_sawtooth_zone();
    reference.note_on(60, 100);
    reference.note_on(67, 100);
    let baseline = render(&mut reference, 24);

    assert_eq!(
        zero_crossings(&untouched[1024..]),
        zero_crossings(&baseline[1024..]),
        "expression addressed to a silent note must not touch sounding voices"
    );
}
