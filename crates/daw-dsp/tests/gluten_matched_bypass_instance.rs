//! Gain-matched bypass is observable at the shipped instance's stereo buffers.

use daw_dsp::gluten::GlutenInstance;

const SAMPLE_RATE: f32 = 48_000.0;
const BLOCK: usize = 128;

fn configured_instance(match_bypass: bool) -> GlutenInstance {
    let mut instance = GlutenInstance::new(SAMPLE_RATE);
    for (name, value) in [
        ("threshold", -30.0),
        ("ratio", 8.0),
        ("attack", 1.0),
        ("release", 200.0),
        ("makeup", 0.0),
        ("gain_match_bypass", if match_bypass { 1.0 } else { 0.0 }),
    ] {
        instance.set_param(name, value);
    }
    instance
}

fn render(instance: &mut GlutenInstance, input: &[(f32, f32); BLOCK]) -> [(f32, f32); BLOCK] {
    let left = instance.get_input_left_ptr();
    let right = instance.get_input_right_ptr();
    for (index, &(l, r)) in input.iter().enumerate() {
        // SAFETY: index is within the fixed 4096-sample left input buffer.
        let left_slot = unsafe { left.add(index) };
        // SAFETY: left_slot points to the writable input buffer.
        unsafe { *left_slot = l };
        // SAFETY: index is within the fixed 4096-sample right input buffer.
        let right_slot = unsafe { right.add(index) };
        // SAFETY: right_slot points to the writable input buffer.
        unsafe { *right_slot = r };
    }

    let left = instance.process(BLOCK as u32);
    let right = instance.get_right_ptr();
    std::array::from_fn(|index| {
        // SAFETY: index is within the BLOCK samples written by process.
        let left_slot = unsafe { left.add(index) };
        // SAFETY: left_slot points to an initialized output sample.
        let l = unsafe { *left_slot };
        // SAFETY: index is within the BLOCK samples written by process.
        let right_slot = unsafe { right.add(index) };
        // SAFETY: right_slot points to an initialized output sample.
        let r = unsafe { *right_slot };
        (l, r)
    })
}

#[test]
fn matched_bypass_scales_both_channels_after_compression() {
    let mut matched = configured_instance(true);
    let mut dry = configured_instance(false);
    let warmup = std::array::from_fn(|n| {
        let phase = std::f32::consts::TAU * n as f32 / BLOCK as f32;
        (0.25 * phase.sin(), 0.18 * (phase + 0.4).sin())
    });

    let coeff = (-1.0 / (0.4 * SAMPLE_RATE)).exp();
    let mut input_loudness = 0.0;
    let mut output_loudness = 0.0;
    for _ in 0..40 {
        let output = render(&mut matched, &warmup);
        let reference = render(&mut dry, &warmup);
        assert_eq!(output, reference, "identical compression warm-up");
        for (&(l, r), &(out_l, out_r)) in warmup.iter().zip(output.iter()) {
            input_loudness = coeff * input_loudness + (1.0 - coeff) * (l * l + r * r) * 0.5;
            output_loudness =
                coeff * output_loudness + (1.0 - coeff) * (out_l * out_l + out_r * out_r) * 0.5;
        }
    }
    assert!(matched.get_gr_db() < -1.0, "warm-up must compress");
    let gain = (input_loudness / output_loudness).sqrt().clamp(0.1, 10.0);
    assert!(gain > 1.05, "warm-up must produce nonunity compensation");

    matched.set_param("bypass", 1.0);
    dry.set_param("bypass", 1.0);
    let probe = std::array::from_fn(|n| {
        let phase = std::f32::consts::TAU * n as f32 / BLOCK as f32;
        (0.05 * phase.sin(), -0.03 * (phase + 0.7).cos())
    });
    let dry_output = render(&mut dry, &probe);
    let matched_output = render(&mut matched, &probe);
    assert_eq!(dry_output, probe, "unmatched bypass passes dry stereo");
    for ((l, r), (dry_l, dry_r)) in matched_output.iter().zip(dry_output.iter()) {
        assert!((l - dry_l * gain).abs() < 1e-5, "left sample shape");
        assert!((r - dry_r * gain).abs() < 1e-5, "right sample shape");
    }
}
