//! Public PCM witnesses for the cymbal stick sound, wash, and snapshot boundary.

use std::f64::consts::{PI, TAU};
use std::slice;

use daw_dsp::toaster::ToasterInstance;

const LEGACY: f32 = 0.0;
const RIDE: f32 = 1.0;
const CRASH: f32 = 2.0;
const BLOCK: usize = 128;

fn dry_cymbal(sample_rate: usize, articulation: f32, volume: f32) -> ToasterInstance {
    let mut instance = ToasterInstance::new(sample_rate as f32, 16);
    instance.set_param("reverb_mix", 0.0);
    instance.set_param("delay_mix", 0.0);
    instance.set_pad_param(0, "engine_type", 6.0);
    if articulation != LEGACY {
        instance.set_pad_param(0, "cymbal_articulation", articulation);
    }
    instance.set_pad_param(0, "volume", volume);
    instance
}

fn append_pcm(instance: &mut ToasterInstance, frames: usize, pcm: &mut Vec<f32>) {
    let mut remaining = frames;
    while remaining > 0 {
        let block = remaining.min(BLOCK);
        let left = instance.process(block as u32);
        // SAFETY: process returns the instance's left channel, sized for up to
        // 4096 frames. No mutation occurs before this read of at most BLOCK.
        pcm.extend_from_slice(unsafe { slice::from_raw_parts(left, block) });
        remaining -= block;
    }
    assert_eq!(instance.get_nan_flush_count(), 0.0);
}

fn hit(rate: usize, articulation: f32, velocity: f32, volume: f32) -> Vec<f32> {
    let mut instance = dry_cymbal(rate, articulation, volume);
    let mut pcm = Vec::new();
    instance.note_on(0, velocity, 60);
    append_pcm(&mut instance, rate * 8 / 5, &mut pcm);
    pcm
}

fn window(pcm: &[f32], rate: usize, start_ms: usize, end_ms: usize) -> &[f32] {
    &pcm[start_ms * rate / 1000..end_ms * rate / 1000]
}

fn rms(pcm: &[f32]) -> f32 {
    let energy: f32 = pcm.iter().map(|sample| sample * sample).sum();
    (energy / pcm.len() as f32).sqrt()
}

fn peak(pcm: &[f32]) -> f32 {
    pcm.iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()))
}

/// Sum the energy near the advertised ride partials. A Hann window keeps
/// broadband transients elsewhere from reading as sustained modal energy.
fn ping_share(pcm: &[f32], rate: usize) -> f64 {
    let mut samples = Vec::with_capacity(pcm.len());
    let mut norm = 0.0;
    let mut energy = 0.0;
    for (n, sample) in pcm.iter().enumerate() {
        let weight = (PI * n as f64 / pcm.len() as f64).sin().powi(2);
        let sample = f64::from(*sample);
        samples.push(sample * weight);
        norm += weight;
        energy += sample * sample * weight;
    }
    [1537.0, 2083.0, 2771.0, 3451.0, 4621.0, 6247.0]
        .iter()
        .map(|hz| {
            let step = TAU * hz / rate as f64;
            let (cos, sin) =
                samples
                    .iter()
                    .enumerate()
                    .fold((0.0, 0.0), |(re, im), (n, sample)| {
                        let (s, c) = (step * n as f64).sin_cos();
                        (re + sample * c, im + sample * s)
                    });
            2.0 * (cos * cos + sin * sin) / (energy * norm)
        })
        .sum()
}

/// The difference removes slow components and weights the upper spectrum.
/// Normalizing to total energy keeps this independent of peak or pad volume.
fn treble_balance(pcm: &[f32]) -> f32 {
    let difference_energy: f32 = pcm.windows(2).map(|x| (x[1] - x[0]).powi(2)).sum();
    let energy: f32 = pcm.iter().map(|sample| sample * sample).sum();
    difference_energy / energy
}

#[test]
fn ride_plays_immediate_stick_definition_and_crash_blooms_then_darkens() {
    for rate in [44_100, 48_000, 96_000] {
        let ride = hit(rate, RIDE, 100.0, 0.8);
        let crash = hit(rate, CRASH, 100.0, 0.8);

        let ride_onset = rms(window(&ride, rate, 0, 3));
        let crash_onset = rms(window(&crash, rate, 0, 3));
        assert!(
            ride_onset > 0.04 && crash_onset > 0.04,
            "onsets at {rate} Hz"
        );
        assert!(
            rms(window(&ride, rate, 12, 32)) < 0.85 * ride_onset,
            "ride at {rate} Hz"
        );
        assert!(
            rms(window(&crash, rate, 12, 32)) > 1.4 * crash_onset,
            "crash at {rate} Hz"
        );

        let ride_ping = ping_share(window(&ride, rate, 35, 135), rate);
        let crash_ping = ping_share(window(&crash, rate, 35, 135), rate);
        assert!(
            ride_ping > 0.45 && crash_ping < 0.06,
            "modal shares at {rate}: {ride_ping}, {crash_ping}"
        );

        let crash_bloom = treble_balance(window(&crash, rate, 18, 70));
        let crash_tail = treble_balance(window(&crash, rate, 280, 440));
        assert!(
            crash_tail < 0.90 * crash_bloom,
            "crash treble at {rate}: {crash_bloom}, {crash_tail}"
        );

        let ride_late = rms(window(&ride, rate, 280, 440)) / ride_onset;
        let crash_late = rms(window(&crash, rate, 280, 440)) / crash_onset;
        assert!(
            crash_late > 5.0 * ride_late,
            "relative sustain at {rate}: {ride_late}, {crash_late}"
        );
    }
}

#[test]
fn harder_hits_raise_level_and_excite_more_wash_independently_of_pad_volume() {
    let rate = 48_000;
    for mode in [RIDE, CRASH] {
        let hits = [35.0, 75.0, 127.0].map(|velocity| hit(rate, mode, velocity, 1.0));
        let levels = hits.each_ref().map(|pcm| peak(window(pcm, rate, 0, 150)));
        assert!(levels[0] > 0.025 && levels[0] < levels[1] && levels[1] < levels[2]);
        assert!(levels[2] < 0.7, "mode {mode} peak: {:?}", levels[2]);

        let wash = hits
            .each_ref()
            .map(|pcm| rms(window(pcm, rate, 420, 590)) / rms(window(pcm, rate, 0, 3)));
        assert!(
            wash[2] > 1.15 * wash[0],
            "mode {mode} wash ratios: {wash:?}"
        );

        let quiet_knob = hit(rate, mode, 127.0, 0.5);
        let quiet_peak = peak(window(&quiet_knob, rate, 0, 150));
        let error = hits[2]
            .iter()
            .zip(&quiet_knob)
            .map(|(full, half)| (full * 0.5 - half).abs())
            .fold(0.0, f32::max);
        assert!(
            quiet_peak > 0.03 && error < 1e-7,
            "mode {mode} volume error: {error}"
        );
    }
}

#[test]
fn same_engine_kit_reset_and_recycled_voice_restore_the_legacy_hit() {
    let rate = 48_000;
    let fresh = hit(rate, LEGACY, 100.0, 0.8);
    assert!(peak(&fresh) > 0.1);
    for mode in [RIDE, CRASH] {
        let mut instance = dry_cymbal(rate, mode, 0.8);
        instance.note_on(0, 100.0, 60);
        let mut articulated = Vec::new();
        append_pcm(&mut instance, 2048, &mut articulated);
        assert!(peak(&articulated) > 0.05 && articulated != fresh[..2048]);

        instance.note_off(0);
        let mut choke = Vec::new();
        append_pcm(&mut instance, 16_384, &mut choke);
        assert!(peak(&choke[128..512]) > 1e-5, "mode {mode} choke must fade");
        assert!(
            peak(&choke[4096..]) < 1e-6,
            "mode {mode} choke must release"
        );

        instance.set_pad_param(0, "engine_type", 6.0);
        instance.note_on(0, 100.0, 60);
        let mut after_reset = Vec::new();
        append_pcm(&mut instance, 2048, &mut after_reset);
        let error = after_reset
            .iter()
            .zip(&fresh)
            .map(|(actual, expected)| (actual - expected).abs())
            .fold(0.0, f32::max);
        assert!(
            error < 1e-6,
            "mode {mode} left stale PCM after reset: {error}"
        );
    }

    let unrecognized = hit(rate, 1.4, 100.0, 0.8);
    assert_eq!(
        unrecognized, fresh,
        "unknown articulation must play as legacy"
    );
}

#[test]
fn repeated_ride_hits_keep_stick_definition_and_headroom() {
    let rate = 48_000;
    let mut instance = dry_cymbal(rate, RIDE, 0.8);
    let eighth = rate * 30 / 170;
    let mut pcm = Vec::new();
    for velocity in [127.0, 85.0, 105.0, 85.0].into_iter().cycle().take(16) {
        instance.note_on(0, velocity, 60);
        append_pcm(&mut instance, eighth, &mut pcm);
    }
    assert!(peak(&pcm) < 0.65);
    for onsets in pcm.chunks_exact(eighth).skip(1) {
        let stick = rms(window(onsets, rate, 0, 5));
        let ring = rms(window(onsets, rate, 130, 170));
        assert!(
            stick > 0.03 && stick > 1.8 * ring,
            "stick: {stick}, ring: {ring}"
        );
    }
}
