use super::super::test_support::{noise_block, rms, ROUTING_PARALLEL, SAMPLE_RATE};
use super::super::*;
use super::*;
use std::f32::consts::PI;

/// Every band's alignment ring has to keep moving even when the band is
/// skipped, or the moment it comes back it flushes out audio from before
/// the skip. Probed here through the paths that skip a band without
/// calling `process_sample`: solo, mid/side, and bypass.
///
/// The ring is checked directly rather than through the output, because
/// the stale audio is a handful of samples wide and a level assertion
/// would not distinguish it from the band's normal signal.
#[test]
fn skipped_bands_keep_their_alignment_rings_moving() {
    const PROBE_BLOCK: usize = 70;

    // Returns (frames the ring advanced, loudest sample left in it).
    let advance = |configure: &dyn Fn(&mut BacteriaEngine), band: usize| -> (usize, f32) {
        let mut engine = BacteriaEngine::new(SAMPLE_RATE);
        engine.set_param("globalRouting", ROUTING_PARALLEL);
        engine.set_param("bandCount", 3.0);
        engine.set_param("distortionEnabled", 1.0);
        engine.set_param("oversampling", 8.0);
        configure(&mut engine);

        let before = engine.bands[band].alignment.write;
        let mut left = vec![0.1_f32; PROBE_BLOCK];
        let mut right = vec![0.1_f32; PROBE_BLOCK];
        engine.process_block(&mut left, &mut right);

        let ring = &engine.bands[band].alignment;
        let frames = (ring.write + ALIGNMENT_RING_LEN - before) % ALIGNMENT_RING_LEN;
        // A skipped band contributes nothing, so what it clocks through
        // must be silence. Advancing the pointer while writing signal
        // would still satisfy the frame count and hand the band a blip
        // to emit the moment it comes back.
        let loudest = ring
            .left
            .iter()
            .chain(ring.right.iter())
            .fold(0.0_f32, |worst, s| worst.max(s.abs()));
        (frames, loudest)
    };

    // A block that is a whole number of ring laps lands the write pointer
    // back where it started, which is indistinguishable from frozen.
    let expected = PROBE_BLOCK % ALIGNMENT_RING_LEN;
    assert_ne!(expected, 0, "probe block length must not alias the ring");

    let cases = [
        // Band 1 is skipped because band 0 is soloed.
        ("solo", 1usize, 1.0_f32, "band0_solo"),
        // Mid/side drives bands 0 and 1 only; band 2 is skipped.
        ("mid/side", 2, 2.0, "globalRouting"),
        // Bypass skips every band.
        ("bypass", 1, 1.0, "bypass"),
    ];

    for (label, band, value, param) in cases {
        let (frames, loudest) = advance(&|engine| engine.set_param(param, value), band);
        assert_eq!(
            frames, expected,
            "{label} froze band {band}'s ring ({frames} of {expected} frames)"
        );
        assert!(
            loudest == 0.0,
            "{label} clocked {loudest} through band {band}'s ring instead of silence"
        );
    }
}

/// A band dropping below `bandCount` stops being advanced at all — no
/// `process_sample`, no `skip_sample` — so its ring freezes holding real
/// audio. Raising the count back over that index must not flush it out.
///
/// Driven with silence after the count is restored, so anything the band
/// emits came from before the shrink.
#[test]
fn a_band_dropped_by_band_count_does_not_replay_stale_audio() {
    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.set_param("globalRouting", ROUTING_PARALLEL);
    engine.set_param("bandCount", 4.0);
    engine.set_param("distortionEnabled", 1.0);
    engine.set_param("oversampling", 8.0);
    engine.set_param("band3_oversampling", 1.0);

    // Fill band 3's ring with real content.
    let mut seed = 3u32;
    let mut left = noise_block(256, &mut seed);
    let mut right = noise_block(256, &mut seed);
    engine.process_block(&mut left, &mut right);

    // Drop it out of the sum, then bring it back.
    engine.set_param("bandCount", 1.0);
    engine.set_param("bandCount", 4.0);
    engine.set_param("band3_solo", 1.0);

    // Silence in: any output is stale audio from before the shrink.
    let mut silent_l = vec![0.0_f32; 64];
    let mut silent_r = vec![0.0_f32; 64];
    engine.process_block(&mut silent_l, &mut silent_r);

    let leaked = silent_l
        .iter()
        .chain(silent_r.iter())
        .fold(0.0_f32, |worst, s| worst.max(s.abs()));
    assert!(
        leaked < 1.0e-6,
        "band 3 flushed {leaked:.4} of pre-shrink audio when bandCount grew back"
    );
}

/// Muting a band with the frequency shifter running must empty the shifter,
/// not pause it.
///
/// The Hilbert network is eight all-pass sections with pole radius up to
/// 0.9987 — ~5500 samples of memory, where the collapsed one-pole structure
/// it replaced held about one. A frozen network keeps the whole burst and
/// hands it back on the first samples after the unmute, above full scale,
/// on every band at once.
#[test]
fn unmuting_a_band_does_not_flush_the_frequency_shifter() {
    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.set_param("freqShiftEnabled", 1.0);
    engine.set_param("freqShiftHz", 200.0);
    engine.set_param("freqShiftMix", 1.0);

    // Load the network up with loud audio.
    for block in 0..40usize {
        let mut left: Vec<f32> = (0..512usize)
            .map(|i| {
                let n = (block * 512 + i) % 4_800;
                (2.0 * PI * 440.0 * n as f32 / SAMPLE_RATE).sin()
            })
            .collect();
        let mut right = left.clone();
        engine.process_block(&mut left, &mut right);
    }

    // Mute, run a little, unmute — the ordinary performance gesture.
    engine.set_param("mute", 1.0);
    let mut muted_l = vec![0.0_f32; 64];
    let mut muted_r = vec![0.0_f32; 64];
    engine.process_block(&mut muted_l, &mut muted_r);
    engine.set_param("mute", 0.0);

    let mut silent_l = vec![0.0_f32; 8_192];
    let mut silent_r = vec![0.0_f32; 8_192];
    engine.process_block(&mut silent_l, &mut silent_r);

    let burst = silent_l
        .iter()
        .chain(silent_r.iter())
        .fold(0.0_f32, |worst, s| worst.max(s.abs()));
    assert!(
        burst < 1.0e-3,
        "unmuting over silence produced {burst} ({:.1} dBFS) — the frequency \
         shifter flushed what it was holding while muted",
        20.0 * burst.max(1e-12).log10()
    );
}

// ---- band metering ---------------------------------------------------

/// A band the routing skips produced nothing, so its meter has to say so.
/// Only the bands that were processed had their level published, which
/// left every other bar standing at whatever the band was playing the
/// instant it was skipped — soloing one band froze the rest of the meters
/// rather than dropping them.
#[test]
fn the_meter_of_a_skipped_band_falls() {
    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.set_param("bandCount", 3.0);
    engine.set_param("crossoverFreq1", 500.0);
    engine.set_param("crossoverFreq2", 4_000.0);

    let mut seed = 17u32;
    let mut left = noise_block(4_096, &mut seed);
    let mut right = noise_block(4_096, &mut seed);
    engine.process_block(&mut left, &mut right);

    let loaded = engine.band_levels()[1];
    assert!(
        loaded > 1.0e-3,
        "band 1 never registered a level to fall from ({loaded})"
    );

    // Solo band 0 and keep the same signal running: band 1 is skipped from
    // here on, so its bar has to come down.
    engine.set_param("band0_solo", 1.0);
    for _ in 0..8 {
        let mut solo_l = noise_block(4_096, &mut seed);
        let mut solo_r = noise_block(4_096, &mut seed);
        engine.process_block(&mut solo_l, &mut solo_r);
    }

    let skipped = engine.band_levels()[1];
    assert!(
        skipped < 0.01 * loaded,
        "band 1's meter held {skipped} of its {loaded} after being soloed away"
    );
}

/// The same for a band dropped below `bandCount`, which is not advanced at
/// all — with the transport stopped no block would ever run to clear it,
/// so the count change itself has to.
#[test]
fn dropping_a_band_below_the_count_clears_its_meter() {
    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.set_param("bandCount", 3.0);
    engine.set_param("crossoverFreq1", 500.0);

    let mut seed = 29u32;
    let mut left = noise_block(2_048, &mut seed);
    let mut right = noise_block(2_048, &mut seed);
    engine.process_block(&mut left, &mut right);
    assert!(engine.band_levels()[2] > 1.0e-4);

    engine.set_param("bandCount", 1.0);
    assert_eq!(
        engine.band_levels()[2],
        0.0,
        "band 2 kept its bar after dropping out of the band count"
    );
}

// ---- spectral path ---------------------------------------------------

/// The blur/freeze stage rendered the raw overlap-add reconstruction,
/// which for a Hann pair at a hop of N/4 carries a gain of exactly 3/2.
/// Switching `spectralEnabled` on therefore added +3.5 dB to the band on
/// top of whatever the blur did. The correction had landed on the Smudge
/// wrapper only.
///
/// Measured through the one configuration where the transform is an
/// identity — `spectralBlur` 0 passes magnitudes and phases untouched — so
/// the only thing left between the two renders is the gain.
#[test]
fn the_spectral_stage_does_not_change_the_bands_level() {
    const BLOCK: usize = 32_768;
    // Past the stage's own 2048-sample window and the crossover warmup.
    const TAIL: usize = 8_192;

    let render = |spectral: f32| -> f32 {
        let mut engine = BacteriaEngine::new(SAMPLE_RATE);
        engine.set_param("mix", 1.0);
        engine.set_param("spectralBlur", 0.0);
        engine.set_param("spectralMix", 1.0);
        engine.set_param("spectralEnabled", spectral);

        let mut seed = 77u32;
        let mut left = noise_block(BLOCK, &mut seed);
        let mut right = noise_block(BLOCK, &mut seed);
        engine.process_block(&mut left, &mut right);
        rms(&left[TAIL..])
    };

    let bypassed = render(0.0);
    let engaged = render(1.0);
    assert!(bypassed > 1.0e-3, "the reference render is silent");

    let gain_db = 20.0 * (engaged / bypassed).log10();
    assert!(
        gain_db.abs() < 0.5,
        "switching the spectral stage on moved the band {gain_db:+.2} dB; \
         the overlap-add gain is not being divided back out"
    );
}

/// The stage costs a whole analysis window and the host was never told.
/// The lo-fi codec's frame is folded in on exactly these terms — see
/// `reported_latency_includes_the_lofi_codec_frame` — and this is the same
/// omission on the other transform in the band.
#[test]
fn reported_latency_includes_the_spectral_window() {
    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    let quiet = engine.latency_samples();

    engine.set_param("spectralEnabled", 1.0);
    assert_eq!(
        engine.latency_samples(),
        quiet + 2_048,
        "engaging the spectral stage added delay the host was never told about"
    );

    engine.set_param("spectralEnabled", 0.0);
    assert_eq!(
        engine.latency_samples(),
        quiet,
        "the spectral stage kept reporting delay after being switched off"
    );
}

/// And it has to deliver the delay it reports, not merely declare it:
/// the stage holds its own dry tap back to match, so the whole band
/// arrives one window late rather than half of it arriving on time.
///
/// Measured as the abs-weighted centroid of the impulse response, the way
/// `device_delay_lands_on_the_configured_latency_target` measures the
/// oversampled path.
#[test]
fn the_spectral_band_delivers_the_delay_it_reports() {
    const IMPULSE: f32 = 0.5;
    const BLOCK: usize = 16_384;

    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.set_param("mix", 1.0);
    engine.set_param("spectralBlur", 0.0);
    engine.set_param("spectralMix", 0.5);
    engine.set_param("spectralEnabled", 1.0);

    let mut left = vec![0.0_f32; BLOCK];
    left[0] = IMPULSE;
    let mut right = left.clone();
    engine.process_block(&mut left, &mut right);

    let mut numerator = 0.0_f32;
    let mut denominator = 0.0_f32;
    for (index, sample) in left.iter().enumerate() {
        numerator += index as f32 * sample.abs();
        denominator += sample.abs();
    }
    assert!(denominator > 1.0e-4, "the impulse never came out");
    let centroid = numerator / denominator;

    let reported = engine.latency_samples() as f32;
    assert!(
        (centroid - reported).abs() < 8.0,
        "the spectral band reports {reported} samples of delay and delivers a \
         centroid of {centroid:.1} — half its output is arriving a window early"
    );
}
