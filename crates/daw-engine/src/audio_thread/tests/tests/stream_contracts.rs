use super::*;

#[test]
fn a_device_that_cannot_exceed_the_callback_limit_keeps_its_buffer_preference_untouched() {
    // Asking rewrites a device-global, user-facing setting on CoreAudio, so
    // a device whose whole range the callback can already carry must not be
    // asked for anything at all.
    assert_eq!(
        super::negotiated_buffer_size(&SupportedBufferSize::Range { min: 64, max: 2048 }),
        BufferSize::Default
    );
}

#[test]
fn a_device_topping_out_exactly_at_the_callback_limit_keeps_its_buffer_preference_untouched() {
    // The boundary is the whole gate: a 4096-frame ceiling is still within
    // the callback's reach, so there is nothing to prevent.
    assert_eq!(
        super::negotiated_buffer_size(&SupportedBufferSize::Range {
            min: 1024,
            max: super::MAX_CALLBACK_FRAMES as u32
        }),
        BufferSize::Default
    );
}

#[test]
fn a_device_reaching_past_the_callback_limit_is_asked_for_the_preferred_period() {
    assert_eq!(
        super::negotiated_buffer_size(&SupportedBufferSize::Range { min: 64, max: 8192 }),
        BufferSize::Fixed(super::PREFERRED_BUFFER_FRAMES)
    );
}

#[test]
fn a_device_reaching_past_the_limit_with_a_coarse_minimum_is_asked_for_that_minimum() {
    // The preferred period is unavailable here, so the request is clamped up
    // to the smallest period the device advertises — still within reach.
    assert_eq!(
        super::negotiated_buffer_size(&SupportedBufferSize::Range {
            min: 4096,
            max: 8192
        }),
        BufferSize::Fixed(super::MAX_CALLBACK_FRAMES as u32)
    );
}

#[test]
fn a_device_whose_minimum_period_exceeds_the_callback_limit_keeps_the_device_default() {
    // Nothing this device can be asked for stays within reach, so mutating
    // its preference would buy nothing.
    assert_eq!(
        super::negotiated_buffer_size(&SupportedBufferSize::Range {
            min: 6144,
            max: 8192
        }),
        BufferSize::Default
    );
    assert_eq!(
        super::negotiated_buffer_size(&SupportedBufferSize::Range {
            min: 8192,
            max: 16384
        }),
        BufferSize::Default
    );
}

#[test]
fn a_degenerate_empty_range_keeps_the_device_default_rather_than_asking_for_zero_frames() {
    assert_eq!(
        super::negotiated_buffer_size(&SupportedBufferSize::Range { min: 0, max: 0 }),
        BufferSize::Default
    );
}

#[test]
fn a_device_advertising_no_buffer_range_keeps_the_device_default() {
    assert_eq!(
        super::negotiated_buffer_size(&SupportedBufferSize::Unknown),
        BufferSize::Default
    );
}

#[test]
fn the_fallback_build_asks_for_nothing_even_where_negotiation_would_intervene() {
    // The retry exists because a `Fixed` request can be the sole reason a
    // build fails, so it must not carry one on any device.
    let negotiable = SupportedBufferSize::Range { min: 64, max: 8192 };

    assert_eq!(
        super::effective_buffer_size(&negotiable, false),
        BufferSize::Fixed(super::PREFERRED_BUFFER_FRAMES)
    );
    assert_eq!(
        super::effective_buffer_size(&negotiable, true),
        BufferSize::Default
    );
}

#[test]
fn a_stereo_device_interleaves_left_and_right_unchanged() {
    let left = [0.25_f32, 0.5, 0.75];
    let right = [-0.25_f32, -0.5, -0.75];
    let mut chunk = [0.0_f32; 6];

    super::render::write_interleaved(&mut chunk, &left, &right, 2, 3);

    assert_eq!(chunk, [0.25, -0.25, 0.5, -0.5, 0.75, -0.75]);
}

#[test]
fn a_mono_device_downmixes_as_the_average_of_both_channels() {
    let left = [1.0_f32, 0.0];
    let right = [-1.0_f32, 0.5];
    let mut chunk = [0.0_f32; 2];

    super::render::write_interleaved(&mut chunk, &left, &right, 1, 2);

    // (1.0 + -1.0) / 2 = 0.0, (0.0 + 0.5) / 2 = 0.25
    assert_eq!(chunk, [0.0, 0.25]);
}

#[test]
fn a_multichannel_device_gets_the_stereo_pair_on_the_first_two_channels_and_silence_elsewhere() {
    let left = [0.6_f32];
    let right = [0.3_f32];
    // A 6-channel (5.1) device: one frame is 6 interleaved samples.
    let mut chunk = [9.0_f32; 6];

    super::render::write_interleaved(&mut chunk, &left, &right, 6, 1);

    assert_eq!(chunk, [0.6, 0.3, 0.0, 0.0, 0.0, 0.0]);
}

#[test]
fn audio_thread_handle_uses_only_derived_thread_traits() {
    let source = concat!(
        include_str!("../../mod.rs"),
        include_str!("../../handle.rs"),
        include_str!("../../liveness.rs"),
        include_str!("../../capture.rs"),
        include_str!("../../capture_fixture.rs"),
        include_str!("../../stream.rs"),
        include_str!("../../render.rs"),
    );
    let unsafe_send = ["unsafe impl ", "Send for AudioThreadHandle"].concat();
    let unsafe_sync = ["unsafe impl ", "Sync for AudioThreadHandle"].concat();

    fn assert_send<T: Send>() {}

    assert!(!source.contains(&unsafe_send));
    assert!(!source.contains(&unsafe_sync));
    assert_send::<AudioThreadHandle>();
}
