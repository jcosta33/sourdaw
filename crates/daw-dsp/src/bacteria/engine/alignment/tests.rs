use super::super::test_support::{impulse_centroid, ROUTING_PARALLEL, SAMPLE_RATE};
use super::*;
use crate::primitives::alias_probe::bin_magnitude;
use std::f32::consts::PI;

/// The oversampled distortion path has real group delay — 6.5 / 9.75 /
/// 11.375 base samples at 2x / 4x / 8x, pinned in `oversample.rs` against
/// the impulse centroid. This reported a hardcoded 0 for every factor, and
/// Wave 3 feeds the number straight into host PDC, so it silently
/// miscompensated by up to ~11 samples whenever oversampling was on.
#[test]
fn reported_latency_tracks_the_oversampling_factor() {
    for (factor, expected) in [(1.0_f32, 0_u32), (2.0, 7), (4.0, 10), (8.0, 11)] {
        let mut engine = BacteriaEngine::new(48_000.0);
        engine.set_param("oversampling", factor);
        assert_eq!(
            engine.latency_samples(),
            expected,
            "oversampling {factor}x must report {expected} samples of latency"
        );
    }
}

/// Bands are summed, so the report follows the longest ACTIVE band — and
/// a stale factor on a band beyond `bandCount` must not inflate it.
#[test]
fn reported_latency_follows_the_longest_active_band() {
    let mut engine = BacteriaEngine::new(48_000.0);
    engine.set_param("globalRouting", ROUTING_PARALLEL);
    engine.set_param("bandCount", 2.0);
    engine.set_param("band0_oversampling", 2.0);
    engine.set_param("band1_oversampling", 8.0);
    assert_eq!(
        engine.latency_samples(),
        11,
        "the report must follow the 8x band, not the 2x one"
    );

    engine.set_param("band1_oversampling", 2.0);
    engine.set_param("band2_oversampling", 8.0);
    assert_eq!(
        engine.latency_samples(),
        7,
        "band 2 is beyond bandCount=2 and must not inflate the report"
    );
}

/// Base-rate group delay of one oversampling factor, mirroring
/// `OversamplingChain::latency_samples` (pinned there against the impulse
/// centroid).
fn factor_latency(factor: f32) -> f32 {
    match factor as usize {
        2 => 6.5,
        4 => 9.75,
        8 => 11.375,
        _ => 0.0,
    }
}

/// One band's oversampling configuration for the summing probes below.
///
/// The distortion flag matters as much as the factor: the oversampler is
/// only in the path while the distortion stage runs, so a band carrying
/// 8x with distortion off delays nothing.
#[derive(Clone, Copy)]
struct BandSetup {
    factor: f32,
    distortion: bool,
}

/// Base-rate delay the band actually imposes with this setup.
fn engaged_latency(setup: BandSetup) -> f32 {
    if setup.distortion {
        return factor_latency(setup.factor);
    }
    0.0
}

/// Magnitude at `freq` of the device output for a two-band split, with the
/// crossover placed on `freq` so both bands carry half the tone and any
/// cancellation between them is maximally exposed.
///
/// Drive is zeroed and the probe kept small so the distortion stage stays
/// near-linear — it has to be enabled for the oversampler to be in the
/// path at all, but its harmonics must not pollute the fundamental bin.
fn two_band_sum_magnitude(setups: [BandSetup; 2], freq: f32) -> f32 {
    const BLOCK: usize = 8_192;
    const WARMUP: usize = 2_048;
    const AMPLITUDE: f32 = 0.1;

    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.set_param("globalRouting", ROUTING_PARALLEL);
    engine.set_param("crossoverFreq1", freq);
    engine.set_param("bandCount", 2.0);
    engine.set_param("drive", 0.0);
    for (index, setup) in setups.iter().enumerate() {
        let enabled = if setup.distortion { 1.0 } else { 0.0 };
        engine.set_param(&format!("band{index}_distortionEnabled"), enabled);
        engine.set_param(&format!("band{index}_oversampling"), setup.factor);
    }

    let mut left: Vec<f32> = (0..BLOCK)
        .map(|n| {
            let phase = 2.0 * PI * freq * n as f32 / SAMPLE_RATE;
            phase.sin() * AMPLITUDE
        })
        .collect();
    let mut right = left.clone();
    engine.process_block(&mut left, &mut right);

    bin_magnitude(&left[WARMUP..], freq, SAMPLE_RATE)
}

/// Bands are summed, so a per-band oversampling factor is also a per-band
/// group delay: 11.375 base samples at 8x against 0 at 1x is ~0.24 ms at
/// 48 kHz, putting a cancellation notch at ~2.1 kHz — audible, and landing
/// exactly on a crossover if the preset placed one there. The same gap
/// opens when two bands share a factor but only one runs its distortion,
/// because the oversampler is bypassed with the stage it feeds.
///
/// Each case is measured against the same split with both bands delayed
/// equally. Pre-compensation every case retained ≤0.03x — near-total
/// cancellation of the tone.
#[test]
fn bands_with_mismatched_group_delay_still_sum_across_the_crossover() {
    let driven = |factor: f32| BandSetup {
        factor,
        distortion: true,
    };
    let cases = [
        [driven(8.0), driven(1.0)],
        [driven(4.0), driven(1.0)],
        [driven(8.0), driven(2.0)],
        [driven(4.0), driven(2.0)],
        [
            driven(8.0),
            BandSetup {
                factor: 8.0,
                distortion: false,
            },
        ],
    ];

    for case in cases {
        let delta = engaged_latency(case[0]) - engaged_latency(case[1]);
        // The frequency whose half period equals the offset — the first
        // place the two bands arrive in antiphase.
        let probe = SAMPLE_RATE / (2.0 * delta);
        let reference = [case[0], case[0]];

        let matched = two_band_sum_magnitude(reference, probe);
        let mismatched = two_band_sum_magnitude(case, probe);
        assert!(
            matched > 1.0e-4,
            "the equal-delay reference collapsed at {probe:.0} Hz \
             ({matched:.6}) — the comparison below would prove nothing"
        );

        let retained = mismatched / matched;
        assert!(
            retained > 0.9,
            "a band delayed {delta} samples more than its neighbour combs \
             at their shared crossover: {retained:.3}x of the equal-delay \
             magnitude survives at {probe:.0} Hz"
        );
    }
}

/// The compensation must land the device on its reported latency and no
/// further: a band whose oversampler already runs gets no padding, and a
/// band that skips it gets exactly enough to match.
///
/// Measured as the abs-weighted centroid of the impulse response, the way
/// `oversample.rs` pins the chain's own delay. The probe is tiny and drive
/// is zeroed so the distortion stage stays near-linear and does not skew
/// the centroid.
#[test]
fn device_delay_lands_on_the_configured_latency_target() {
    const IMPULSE: f32 = 0.01;
    const BLOCK: usize = 512;

    for factor in [1.0_f32, 2.0, 4.0, 8.0] {
        for distortion in [false, true] {
            let mut engine = BacteriaEngine::new(SAMPLE_RATE);
            engine.set_param("drive", 0.0);
            engine.set_param("distortionEnabled", if distortion { 1.0 } else { 0.0 });
            engine.set_param("oversampling", factor);

            let mut left = vec![0.0_f32; BLOCK];
            left[0] = IMPULSE;
            let mut right = left.clone();
            engine.process_block(&mut left, &mut right);

            let mut numerator = 0.0_f32;
            let mut denominator = 0.0_f32;
            for (n, &sample) in left.iter().enumerate() {
                numerator += n as f32 * sample.abs();
                denominator += sample.abs();
            }
            let centroid = numerator / denominator;

            // Every band shares one factor here, so the target is that
            // factor's own delay whether or not the stage that carries it
            // is switched on.
            let target = factor_latency(factor);
            assert!(
                (centroid - target).abs() < 0.55,
                "{factor}x (distortion {distortion}) must present {target} \
                 samples of delay, measured centroid {centroid:.3}"
            );
        }
    }
}

/// The lo-fi codec's framed transform delays the band, so the band has to
/// say so. Its frames are per channel and base-rate, so it is a flat 256.
#[test]
fn reported_latency_includes_the_lofi_codec_frame() {
    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    let quiet = engine.latency_samples();

    engine.set_param("codecArtifact", 0.5);
    assert_eq!(
        engine.latency_samples(),
        quiet + 256,
        "engaging the codec added delay the host was never told about"
    );

    engine.set_param("codecArtifact", 0.0);
    assert_eq!(
        engine.latency_samples(),
        quiet,
        "the codec kept reporting delay after being switched off"
    );
}

/// The wet path costs up to 11.375 samples through an oversampled band.
/// Blended against an undelayed dry tap that is the same comb this change
/// removes between bands, just across the wet/dry mix — invisible at the
/// default `mix` 1.0 and deepest at 0.5.
///
/// Probed at the notch frequency for a 1-band 8x configuration, against
/// the same mix with no oversampling (where dry and wet already agree).
#[test]
fn the_dry_tap_stays_aligned_with_the_wet_path() {
    const BLOCK: usize = 8_192;
    const WARMUP: usize = 2_048;
    const AMPLITUDE: f32 = 0.1;

    // 11.375 samples of wet delay puts the first cancellation here.
    let probe = SAMPLE_RATE / (2.0 * 11.375);

    let render = |factor: f32| -> f32 {
        let mut engine = BacteriaEngine::new(SAMPLE_RATE);
        engine.set_param("drive", 0.0);
        engine.set_param("distortionEnabled", 1.0);
        engine.set_param("oversampling", factor);
        engine.set_param("mix", 0.5);

        let mut left: Vec<f32> = (0..BLOCK)
            .map(|n| {
                let phase = 2.0 * PI * probe * n as f32 / SAMPLE_RATE;
                phase.sin() * AMPLITUDE
            })
            .collect();
        let mut right = left.clone();
        engine.process_block(&mut left, &mut right);
        bin_magnitude(&left[WARMUP..], probe, SAMPLE_RATE)
    };

    let aligned = render(1.0);
    let oversampled = render(8.0);
    assert!(
        aligned > 1.0e-4,
        "the 1x reference collapsed ({aligned:.6}) — nothing to compare against"
    );

    let retained = oversampled / aligned;
    assert!(
        retained > 0.9,
        "at mix 0.5 the oversampled wet path combs against the dry tap: \
         {retained:.3}x of the 1x magnitude survives at {probe:.0} Hz"
    );
}

#[test]
fn mid_side_single_band_delays_side_signal_matching_mid_delay() {
    const BLOCK: usize = 512;
    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    // RoutingMode::MidSide = 2.0
    engine.set_param("globalRouting", 2.0);
    assert!(
        engine.routing == RoutingMode::MidSide,
        "fixture: engine did not select Mid/Side routing"
    );
    engine.set_param("bandCount", 1.0);
    engine.set_param("mix", 1.0);
    // Enable oversampling on band 0 so mid carries group delay
    engine.set_param("band0_distortionEnabled", 1.0);
    engine.set_param("band0_oversampling", 2.0);
    engine.set_param("band0_drive", 0.0);

    let latency = engine.latency_samples() as f32;
    assert!(
        latency > 0.0,
        "oversampled band 0 must present non-zero latency"
    );

    // 1. Pure Side impulse: L = 1.0, R = -1.0 (mid = 0, side = 1.0)
    let mut side_in_l = vec![0.0_f32; BLOCK];
    let mut side_in_r = vec![0.0_f32; BLOCK];
    side_in_l[0] = 1.0;
    side_in_r[0] = -1.0;
    engine.process_block(&mut side_in_l, &mut side_in_r);

    // Side output is (out_l - out_r) * 0.5
    let side_out: Vec<f32> = side_in_l
        .iter()
        .zip(&side_in_r)
        .map(|(&l, &r)| (l - r) * 0.5)
        .collect();
    let side_centroid = impulse_centroid(&side_out);

    // 2. Pure Mid impulse on fresh engine: L = 1.0, R = 1.0 (mid = 1.0, side = 0)
    let mut mid_engine = BacteriaEngine::new(SAMPLE_RATE);
    mid_engine.set_param("globalRouting", 2.0);
    assert!(
        mid_engine.routing == RoutingMode::MidSide,
        "fixture: mid_engine did not select Mid/Side routing"
    );
    mid_engine.set_param("bandCount", 1.0);
    mid_engine.set_param("mix", 1.0);
    mid_engine.set_param("band0_distortionEnabled", 1.0);
    mid_engine.set_param("band0_oversampling", 2.0);
    mid_engine.set_param("band0_drive", 0.0);

    let mut mid_in_l = vec![0.0_f32; BLOCK];
    let mut mid_in_r = vec![0.0_f32; BLOCK];
    mid_in_l[0] = 1.0;
    mid_in_r[0] = 1.0;
    mid_engine.process_block(&mut mid_in_l, &mut mid_in_r);

    let mid_out: Vec<f32> = mid_in_l
        .iter()
        .zip(&mid_in_r)
        .map(|(&l, &r)| (l + r) * 0.5)
        .collect();
    let mid_centroid = impulse_centroid(&mid_out);

    assert!(
        (side_centroid - latency).abs() < 1.0,
        "side signal centroid {side_centroid:.2} must match engine latency {latency:.2}"
    );
    assert!(
        (side_centroid - mid_centroid).abs() < 0.5,
        "side centroid {side_centroid:.2} and mid centroid {mid_centroid:.2} must match"
    );
}

#[test]
fn ms_alignment_kernels_obey_continuous_complex_error_bound() {
    let kernels = ms_alignment_kernels();
    let omega_max = 40_000.0 * std::f64::consts::PI / 44_100.0;
    const POINTS: usize = 32_769;
    for (phase, kernel) in kernels.iter().enumerate().skip(1) {
        let center = 32.0 + phase as f64 / 8.0;
        assert!(kernel.iter().all(|coefficient| coefficient.is_finite()));
        let dc: f64 = kernel.iter().sum();
        let moment: f64 = kernel.iter().enumerate().map(|(k, c)| k as f64 * c).sum();
        let l1: f64 = kernel.iter().map(|c| c.abs()).sum();
        assert!((dc - 1.0).abs() < 2.0e-14, "phase {phase}: DC {dc}");
        assert!(
            (moment - center).abs() < 2.0e-13,
            "phase {phase}: first moment {moment}"
        );
        assert!(l1 <= 2.807443, "phase {phase}: L1 {l1}");
        // E is the actual bank's centered response minus the independent
        // ideal unit response. |E'| <= sum |c[k]| |k-center| encloses gaps
        // between grid points; a grid maximum alone is insufficient.
        let derivative_l: f64 = kernel
            .iter()
            .enumerate()
            .map(|(k, c)| c.abs() * (k as f64 - center).abs())
            .sum();
        let mut grid_maximum = 0.0_f64;
        for j in 0..POINTS {
            let omega = omega_max * j as f64 / (POINTS - 1) as f64;
            let mut re = -1.0;
            let mut im = 0.0;
            for (k, coefficient) in kernel.iter().enumerate() {
                let angle = omega * (k as f64 - center);
                re += coefficient * angle.cos();
                im -= coefficient * angle.sin();
            }
            grid_maximum = grid_maximum.max(re.hypot(im));
        }
        // The final margin includes f64 coefficient/evaluation error and
        // one f32 output rounding for unit-bounded input (2^-24 * L1).
        let enclosed = grid_maximum
            + derivative_l * omega_max / (2.0 * (POINTS - 1) as f64)
            + 1.0e-10
            + 2.0e-7;
        println!("M/S phase {phase}: DC {dc:.16}, moment {moment:.15}, L1 {l1:.9}, continuous complex bound {enclosed:.12}");
        assert!(
            enclosed <= 0.00075,
            "phase {phase}: continuous error {enclosed}"
        );
    }
}

#[test]
fn ms_alignment_integer_reads_are_exact_and_history_keeps_clocking() {
    let kernels = ms_alignment_kernels();
    for delay in [0, 1, 39, 4396] {
        let mut ring = MsAlignmentDelay::new();
        ring.configure(delay * 8, true);
        let source = [0.25_f32, -0.0, -0.375, f32::MIN_POSITIVE];
        for n in 0..delay + source.len() + 8 {
            let input = source.get(n).copied().unwrap_or(0.0);
            let expected = n
                .checked_sub(delay)
                .and_then(|i| source.get(i))
                .copied()
                .unwrap_or(0.0);
            assert_eq!(
                ring.process(input, &kernels).to_bits(),
                expected.to_bits(),
                "delay {delay}, frame {n}"
            );
        }
    }
    let mut ring = MsAlignmentDelay::new();
    ring.configure(0, true);
    assert_eq!(ring.process(1.0, &kernels), 1.0);
    for _ in 1..8 {
        ring.process(0.0, &kernels);
    }
    ring.configure(39 * 8, true);
    for n in 8..48 {
        assert_eq!(ring.process(0.0, &kernels), if n == 39 { 1.0 } else { 0.0 });
    }
}

#[test]
fn ms_alignment_fractional_reset_and_inactive_sources_cannot_replay() {
    let kernels = ms_alignment_kernels();
    for phase in 1..8 {
        let mut ring = MsAlignmentDelay::new();
        ring.configure(32 * 8 + phase, true);
        let response: Vec<_> = (0..96)
            .map(|n| ring.process(if n == 0 { 1.0 } else { 0.0 }, &kernels))
            .collect();
        assert!(response.iter().any(|x| x.abs() > 0.5));
        for (actual, coefficient) in response.iter().zip(kernels[phase]) {
            assert_eq!(actual.to_bits(), (coefficient as f32).to_bits());
        }
        ring.process(0.7, &kernels);
        ring.reset();
        assert_eq!(ring.delay_eighths, 32 * 8 + phase);
        assert!(ring.active);
        for _ in 0..128 {
            assert_eq!(ring.process(0.0, &kernels), 0.0);
        }
        ring.process(0.7, &kernels);
        ring.configure(32 * 8 + phase, false);
        assert!(ring.history.iter().all(|&x| x == 0.0));
        for _ in 0..8 {
            assert_eq!(ring.process(1.0, &kernels), 0.0);
        }
        ring.configure(32 * 8 + phase, true);
        for _ in 0..128 {
            assert_eq!(ring.process(0.0, &kernels), 0.0);
        }
    }
}
