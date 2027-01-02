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
        super::effective_buffer_size(&negotiable, None, false),
        BufferSize::Fixed(super::PREFERRED_BUFFER_FRAMES)
    );
    assert_eq!(
        super::effective_buffer_size(&negotiable, Some(0), false),
        BufferSize::Fixed(super::PREFERRED_BUFFER_FRAMES)
    );
    assert_eq!(
        super::effective_buffer_size(&negotiable, None, true),
        BufferSize::Default
    );
}

struct FakeOutputBackend;
struct FakeOpenOutput {
    negotiated: crate::device::NegotiatedOutput,
}

std::thread_local! {
    static FAKE_SUPPORTED_BUFFER_SIZE: std::cell::Cell<SupportedBufferSize> =
        const { std::cell::Cell::new(SupportedBufferSize::Range { min: 128, max: 2048 }) };
}

impl crate::device::OutputBackend for FakeOutputBackend {
    type Open = FakeOpenOutput;

    fn open_default_output(
        request: crate::device::DeviceOpenRequest,
    ) -> Result<Self::Open, crate::device::OutputDeviceError> {
        let supported = FAKE_SUPPORTED_BUFFER_SIZE.with(|slot| slot.get());
        let buffer_size = super::effective_buffer_size(
            &supported,
            request.requested_buffer_frames,
            request.force_default_period,
        );
        let supported_buffer_size_range = match supported {
            SupportedBufferSize::Range { min, max } => {
                crate::device::BufferSizeRange::new(min as usize, max as usize, 1)
            }
            SupportedBufferSize::Unknown => None,
        };
        let granted_buffer_frames = match buffer_size {
            BufferSize::Fixed(frames) => Some(frames as usize),
            BufferSize::Default => None,
        };
        Ok(FakeOpenOutput {
            negotiated: crate::device::NegotiatedOutput {
                sample_rate: 48_000.0,
                channels: 2,
                granted_buffer_frames,
                supported_buffer_size_range,
                device_id: None,
                device_name: None,
                fallback_notice: None,
                supported_sample_rates: Vec::new(),
            },
        })
    }
}

impl crate::device::OpenOutput for FakeOpenOutput {
    type Stream = ();

    fn negotiated(&self) -> crate::device::NegotiatedOutput {
        self.negotiated.clone()
    }

    fn start(
        self,
        _render: crate::device::RenderFn,
        _on_error: crate::device::StreamErrorFn,
    ) -> Result<Self::Stream, crate::device::OutputDeviceError> {
        Ok(())
    }
}

fn open_fake_output(
    supported: SupportedBufferSize,
    requested_buffer_frames: Option<usize>,
    force_default_buffer: bool,
) -> crate::device::NegotiatedOutput {
    FAKE_SUPPORTED_BUFFER_SIZE.with(|slot| slot.set(supported));
    let out = std::sync::OnceLock::new();
    let (_open, negotiated) = super::super::stream::open_negotiated_output::<FakeOutputBackend>(
        crate::device::DeviceOpenRequest {
            force_default_period: force_default_buffer,
            requested_buffer_frames,
            exclusive: false,
            requested_output_device: None,
            preferred_sample_rate: None,
        },
        &out,
    )
    .expect("fake output opens");
    assert_eq!(out.get().cloned(), Some(negotiated.clone()));
    negotiated
}

#[test]
fn requesting_a_buffer_size_clamps_to_the_supported_range_and_reports_bounds() {
    let bounded = SupportedBufferSize::Range {
        min: 128,
        max: 2048,
    };
    let expected_range = crate::device::BufferSizeRange::new(128, 2048, 1);

    for (requested, expected_granted) in [(64, 128), (256, 256), (4096, 2048)] {
        let negotiated = open_fake_output(bounded, Some(requested), false);
        assert_eq!(negotiated.granted_buffer_frames, Some(expected_granted));
        assert_eq!(negotiated.supported_buffer_size_range, expected_range);
    }

    let wide = SupportedBufferSize::Range { min: 64, max: 8192 };
    let clamped_to_ceiling = open_fake_output(wide, Some(8192), false);
    assert_eq!(
        clamped_to_ceiling.granted_buffer_frames,
        Some(super::MAX_CALLBACK_FRAMES)
    );
    assert_eq!(
        clamped_to_ceiling.supported_buffer_size_range,
        crate::device::BufferSizeRange::new(64, 8192, 1)
    );
}

#[test]
fn unrequested_or_unknown_or_fallback_opens_preserve_default_non_intervention() {
    let bounded = SupportedBufferSize::Range { min: 64, max: 2048 };
    let unrequested = open_fake_output(bounded, None, false);
    assert_eq!(unrequested.granted_buffer_frames, None);
    assert_eq!(
        unrequested.supported_buffer_size_range,
        crate::device::BufferSizeRange::new(64, 2048, 1)
    );

    let unknown = open_fake_output(SupportedBufferSize::Unknown, Some(256), false);
    assert_eq!(unknown.granted_buffer_frames, None);
    assert_eq!(unknown.supported_buffer_size_range, None);

    let fallback = open_fake_output(
        SupportedBufferSize::Range {
            min: 128,
            max: 2048,
        },
        Some(256),
        true,
    );
    assert_eq!(fallback.granted_buffer_frames, None);
    assert_eq!(
        fallback.supported_buffer_size_range,
        crate::device::BufferSizeRange::new(128, 2048, 1)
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
