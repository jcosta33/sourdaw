//! Public PCM witnesses for the hand percussion on the existing Shaker engine.

use std::slice;

use daw_dsp::toaster::ToasterInstance;

const LEGACY: f32 = 0.0;
const GUIRO: f32 = 1.0;
const SHEKERE: f32 = 2.0;
const CABASA: f32 = 3.0;
const SHAKER: f32 = 4.0;
const ARTICULATIONS: [f32; 4] = [GUIRO, SHEKERE, CABASA, SHAKER];
const SAMPLE_RATES: [usize; 3] = [44_100, 48_000, 96_000];

fn dry_shaker(rate: usize, articulation: f32) -> ToasterInstance {
    let mut instance = ToasterInstance::new(rate as f32, 16);
    instance.set_param("master_gain", 1.0);
    instance.set_param("reverb_mix", 0.0);
    instance.set_param("delay_mix", 0.0);
    instance.set_pad_param(0, "engine_type", 11.0);
    if articulation != LEGACY {
        instance.set_pad_param(0, "hand_percussion_articulation", articulation);
    }
    instance
}

fn render(instance: &mut ToasterInstance, frames: usize) -> Vec<f32> {
    let mut pcm = Vec::with_capacity(frames);
    while pcm.len() < frames {
        let block = (frames - pcm.len()).min(128);
        let left = instance.process(block as u32);
        // SAFETY: process returns the instance's left output, which holds up to
        // 4096 frames. The block is at most 128 and nothing mutates it during the read.
        pcm.extend_from_slice(unsafe { slice::from_raw_parts(left, block) });
    }
    assert_eq!(instance.get_nan_flush_count(), 0.0);
    assert!(pcm.iter().all(|sample| sample.is_finite()));
    pcm
}

fn hit(rate: usize, articulation: f32, velocity: f32) -> Vec<f32> {
    let mut instance = dry_shaker(rate, articulation);
    instance.note_on(0, velocity, 60);
    render(&mut instance, rate / 4)
}

fn window(pcm: &[f32], rate: usize, start_ms: usize, end_ms: usize) -> &[f32] {
    &pcm[start_ms * rate / 1000..end_ms * rate / 1000]
}

fn energy(pcm: &[f32]) -> f32 {
    pcm.iter().map(|sample| sample * sample).sum()
}

fn rms(pcm: &[f32]) -> f32 {
    (energy(pcm) / pcm.len() as f32).sqrt()
}

fn peak(pcm: &[f32]) -> f32 {
    pcm.iter()
        .fold(0.0_f32, |max, sample| max.max(sample.abs()))
}

fn brightness(pcm: &[f32]) -> f32 {
    // The first difference weights the highs. Dividing by the whole hit's
    // energy rules out distinguishing two models by output gain.
    let high_energy: f32 = pcm.windows(2).map(|pair| (pair[1] - pair[0]).powi(2)).sum();
    high_energy / energy(pcm)
}

#[test]
fn matched_hits_keep_their_contact_timing_and_spectral_balance() {
    for rate in SAMPLE_RATES {
        for velocity in [32.0, 110.0] {
            let [guiro, shekere, cabasa, shaker] =
                ARTICULATIONS.map(|mode| hit(rate, mode, velocity));

            // A distinct first ridge, a gap before the next ridge, then the accelerated scrape.
            assert!(rms(window(&guiro, rate, 0, 4)) > 2.0 * rms(window(&guiro, rate, 8, 12)));
            assert!(energy(window(&guiro, rate, 40, 95)) > 0.3 * energy(&guiro));
            // The bead net reaches and leaves the gourd in groups, with a delayed opening.
            assert!(energy(window(&shekere, rate, 0, 5)) < 0.005 * energy(&shekere));
            assert!(energy(window(&shekere, rate, 48, 78)) > 0.1 * energy(&shekere));
            // The cabasa has a dense, short stroke where the guiro is still scraping.
            assert!(energy(window(&cabasa, rate, 70, 130)) < 0.01 * energy(&cabasa));
            // Shake builds into a sweep instead of starting at the strongest contact.
            assert!(rms(window(&shaker, rate, 15, 25)) > 3.0 * rms(window(&shaker, rate, 0, 5)));
            assert!(energy(window(&shaker, rate, 45, 68)) > 0.03 * energy(&shaker));

            let [gourd, ridges, metal, grains] =
                [&shekere, &guiro, &cabasa, &shaker].map(|pcm| brightness(pcm));
            assert!(
                ridges > 1.2 * gourd && metal > 1.5 * ridges && grains > 1.05 * metal,
                "normalized spectral balance at {rate} Hz, velocity {velocity}: {gourd}, {ridges}, {metal}, {grains}"
            );
        }
    }
}

#[test]
fn performance_velocity_and_pad_volume_are_independent() {
    for rate in SAMPLE_RATES {
        for mode in ARTICULATIONS {
            let [soft, medium, hard] =
                [32.0, 80.0, 127.0].map(|velocity| hit(rate, mode, velocity));
            assert!(peak(&soft) > 0.004 && peak(&hard) < 0.4);
            assert!(
                energy(&medium) > 2.0 * energy(&soft) && energy(&hard) > 1.3 * energy(&medium),
                "velocity response at {rate} Hz, mode {mode}"
            );

            let mut quieter = dry_shaker(rate, mode);
            quieter.set_pad_param(0, "volume", 0.4);
            quieter.note_on(0, 127.0, 60);
            let quieter = render(&mut quieter, rate / 4);
            assert!(
                hard.iter()
                    .zip(quieter)
                    .all(|(full, half)| (0.5 * full - half).abs() < 1e-7),
                "pad volume changes motion or spectrum at {rate} Hz, mode {mode}"
            );
        }
    }
}

#[test]
fn articulated_hit_snapshots_mode_then_engine_reset_restores_legacy() {
    let rate = 48_000;
    let legacy = hit(rate, LEGACY, 100.0);
    assert!(peak(&legacy) > 0.1);

    for mode in ARTICULATIONS {
        let named = hit(rate, mode, 100.0);
        let mut instance = dry_shaker(rate, mode);
        instance.note_on(0, 100.0, 60);
        let mut sounding = render(&mut instance, 512);
        instance.set_pad_param(0, "engine_type", 11.0);
        sounding.extend(render(&mut instance, rate / 4 - 512));
        assert_eq!(
            sounding, named,
            "changing the pad must leave its active voice alone"
        );
        assert_ne!(sounding, legacy);

        render(&mut instance, rate / 4);
        instance.note_on(0, 100.0, 60);
        assert_eq!(
            render(&mut instance, rate / 4),
            legacy,
            "recycled mode {mode}"
        );
    }

    for bad in [-1.0, 1.01, 2.5, 4.01, 5.0, f32::NAN, f32::INFINITY] {
        let mut instance = dry_shaker(rate, GUIRO);
        instance.set_pad_param(0, "hand_percussion_articulation", bad);
        instance.note_on(0, 100.0, 60);
        assert_eq!(
            render(&mut instance, rate / 4),
            legacy,
            "invalid mode {bad}"
        );
    }
}

#[test]
fn overlapping_hard_hits_leave_headroom() {
    for rate in SAMPLE_RATES {
        let mut instance = dry_shaker(rate, LEGACY);
        for (pad, mode) in ARTICULATIONS.into_iter().enumerate() {
            instance.set_pad_param(pad as u8, "engine_type", 11.0);
            instance.set_pad_param(pad as u8, "hand_percussion_articulation", mode);
        }

        let mut max = 0.0_f32;
        // Sixteenth notes at 155 BPM with a hard simultaneous accent per step.
        for _ in 0..8 {
            for pad in 0..ARTICULATIONS.len() {
                instance.note_on(pad as u8, 127.0, 60);
            }
            max = max.max(peak(&render(&mut instance, rate * 15 / 155)));
        }
        assert!(max > 0.08 && max < 0.75, "stack peak at {rate} Hz: {max}");
    }
}
