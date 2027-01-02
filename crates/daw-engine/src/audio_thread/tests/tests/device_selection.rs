use std::cell::RefCell;
use std::sync::OnceLock;

use crate::device::{
    assess_clock_drift_warning, collect_supported_sample_rates, enumerate_audio_devices_with,
    AudioDeviceDescriptor, BufferSizeRange, CaptureFn, DeviceOpenRequest, InputBackend,
    InputOpenRefusal, InputOpenRequest, NegotiatedInput, NegotiatedOutput, OpenInput, OpenOutput,
    OutputBackend, OutputDeviceError, OutputDeviceFallbackNotice, OutputFallbackReason,
    OutputOpenByIdError, RequestedAudioDevice, StreamErrorFn, MACOS_AGGREGATE_DEVICE_HINT,
};
use crate::engine_events::{engine_event_channel, StreamErrorKind, StreamSide};
use crate::retrospective::RetrospectiveWriter;

fn fake_output_open_error() -> OutputDeviceError {
    #[cfg(not(windows))]
    {
        crate::device::cpal_backend::CpalOutputError::UnsupportedSampleFormat
    }
    #[cfg(windows)]
    {
        crate::device::wasapi::backend::WasapiOutputError::ExitedBeforeNegotiating
    }
}

struct FakeMultiDeviceOutputBackend;
struct FakeOpenOutput(NegotiatedOutput);

impl OutputBackend for FakeMultiDeviceOutputBackend {
    type Open = FakeOpenOutput;

    fn open_default_output(request: DeviceOpenRequest) -> Result<Self::Open, OutputDeviceError> {
        Ok(FakeOpenOutput(NegotiatedOutput {
            sample_rate: 48_000.0,
            channels: 2,
            granted_buffer_frames: request.requested_buffer_frames,
            supported_buffer_size_range: BufferSizeRange::new(64, 2048, 64),
            device_id: Some("out-default".to_string()),
            device_name: Some("Built-in Output".to_string()),
            fallback_notice: None,
            supported_sample_rates: vec![48_000],
        }))
    }

    fn open_output_by_id(
        device_id: &str,
        request: DeviceOpenRequest,
    ) -> Result<Self::Open, OutputOpenByIdError> {
        match device_id {
            "out-default" => {
                Self::open_default_output(request).map_err(OutputOpenByIdError::Failed)
            }
            "out-usb" => Ok(FakeOpenOutput(NegotiatedOutput {
                sample_rate: 48_000.0,
                channels: 2,
                granted_buffer_frames: request.requested_buffer_frames,
                supported_buffer_size_range: BufferSizeRange::new(128, 1024, 128),
                device_id: Some("out-usb".to_string()),
                device_name: Some("USB Interface Out".to_string()),
                fallback_notice: None,
                supported_sample_rates: vec![48_000],
            })),
            "out-broken" => Err(OutputOpenByIdError::Failed(fake_output_open_error())),
            _ => Err(OutputOpenByIdError::Missing),
        }
    }

    fn enumerate_outputs() -> Vec<AudioDeviceDescriptor> {
        let mut devices = vec![
            AudioDeviceDescriptor {
                id: "out-a-hdmi".to_string(),
                name: "Zeta HDMI".to_string(),
                is_default: false,
                supported_buffer_size_range: BufferSizeRange::new(64, 1024, 64),
                supported_sample_rates: collect_supported_sample_rates(
                    &[(44_100, 96_000)],
                    Some(48_000),
                ),
            },
            AudioDeviceDescriptor {
                id: "out-z-usb".to_string(),
                name: "Alpha Interface".to_string(),
                is_default: false,
                supported_buffer_size_range: BufferSizeRange::new(128, 512, 64),
                supported_sample_rates: collect_supported_sample_rates(
                    &[(48_000, 48_000)],
                    Some(48_000),
                ),
            },
            AudioDeviceDescriptor {
                id: "out-default".to_string(),
                name: "Zeta Built-in".to_string(),
                is_default: true,
                supported_buffer_size_range: BufferSizeRange::new(128, 2048, 128),
                supported_sample_rates: collect_supported_sample_rates(&[(44_100, 192_000)], None),
            },
        ];
        crate::device::sort_device_descriptors(&mut devices);
        devices
    }
}

impl OpenOutput for FakeOpenOutput {
    type Stream = ();

    fn negotiated(&self) -> NegotiatedOutput {
        self.0.clone()
    }

    fn start(
        self,
        _render: crate::device::RenderFn,
        _on_error: StreamErrorFn,
    ) -> Result<Self::Stream, OutputDeviceError> {
        Ok(())
    }
}

struct FakeMultiDeviceInputBackend;
struct FakeOpenInput(NegotiatedInput);

thread_local! {
    static OPENED_INPUT_DEVICE_IDS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

impl InputBackend for FakeMultiDeviceInputBackend {
    type Open = FakeOpenInput;

    fn open_default_input(request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
        OPENED_INPUT_DEVICE_IDS.with(|ids| ids.borrow_mut().push("in-default".to_string()));
        Ok(FakeOpenInput(NegotiatedInput {
            sample_rate: request.engine_sample_rate,
            channels: 2,
            period_frames: 512,
            device_id: Some("in-default".to_string()),
            device_name: Some("Built-in Mic".to_string()),
        }))
    }

    fn open_input_by_id(
        device_id: &str,
        request: InputOpenRequest,
    ) -> Result<Self::Open, InputOpenRefusal> {
        OPENED_INPUT_DEVICE_IDS.with(|ids| ids.borrow_mut().push(device_id.to_string()));
        match device_id {
            "in-default" => Ok(FakeOpenInput(NegotiatedInput {
                sample_rate: request.engine_sample_rate,
                channels: 2,
                period_frames: 512,
                device_id: Some("in-default".to_string()),
                device_name: Some("Built-in Mic".to_string()),
            })),
            "in-usb" => Ok(FakeOpenInput(NegotiatedInput {
                sample_rate: request.engine_sample_rate,
                channels: 2,
                period_frames: 256,
                device_id: Some("in-usb".to_string()),
                device_name: Some("USB Mic".to_string()),
            })),
            _ => Err(InputOpenRefusal::RequestedDeviceNotFound),
        }
    }

    fn enumerate_inputs() -> Vec<AudioDeviceDescriptor> {
        let mut devices = vec![
            AudioDeviceDescriptor {
                id: "in-usb".to_string(),
                name: "Audio Interface In".to_string(),
                is_default: false,
                supported_buffer_size_range: BufferSizeRange::new(64, 512, 64),
                supported_sample_rates: collect_supported_sample_rates(&[], Some(48_000)),
            },
            AudioDeviceDescriptor {
                id: "in-default".to_string(),
                name: "Built-in Mic".to_string(),
                is_default: true,
                supported_buffer_size_range: BufferSizeRange::new(128, 1024, 128),
                supported_sample_rates: collect_supported_sample_rates(
                    &[(44_100, 48_000)],
                    Some(48_000),
                ),
            },
        ];
        crate::device::sort_device_descriptors(&mut devices);
        devices
    }
}

impl OpenInput for FakeOpenInput {
    type Stream = ();

    fn negotiated(&self) -> NegotiatedInput {
        self.0.clone()
    }

    fn start(
        self,
        _capture: CaptureFn,
        _on_error: StreamErrorFn,
    ) -> Result<Self::Stream, InputOpenRefusal> {
        Ok(())
    }
}

#[test]
fn device_enumeration_sorts_default_first_and_deduplicates_sample_rates() {
    let inventory =
        enumerate_audio_devices_with::<FakeMultiDeviceOutputBackend, FakeMultiDeviceInputBackend>();

    assert_eq!(
        inventory
            .outputs
            .iter()
            .map(|d| (
                d.id.as_str(),
                d.name.as_str(),
                d.is_default,
                d.supported_buffer_size_range,
                d.supported_sample_rates.as_slice(),
            ))
            .collect::<Vec<_>>(),
        vec![
            (
                "out-default",
                "Zeta Built-in",
                true,
                BufferSizeRange::new(128, 2048, 128),
                &[44_100, 48_000, 88_200, 96_000, 176_400, 192_000][..],
            ),
            (
                "out-z-usb",
                "Alpha Interface",
                false,
                BufferSizeRange::new(128, 512, 64),
                &[48_000][..],
            ),
            (
                "out-a-hdmi",
                "Zeta HDMI",
                false,
                BufferSizeRange::new(64, 1024, 64),
                &[44_100, 48_000, 88_200, 96_000][..],
            ),
        ]
    );
    assert_eq!(
        inventory
            .inputs
            .iter()
            .map(|d| (
                d.id.as_str(),
                d.name.as_str(),
                d.is_default,
                d.supported_buffer_size_range,
                d.supported_sample_rates.as_slice(),
            ))
            .collect::<Vec<_>>(),
        vec![
            (
                "in-default",
                "Built-in Mic",
                true,
                BufferSizeRange::new(128, 1024, 128),
                &[44_100, 48_000][..],
            ),
            (
                "in-usb",
                "Audio Interface In",
                false,
                BufferSizeRange::new(64, 512, 64),
                &[48_000][..],
            ),
        ]
    );
}

#[test]
fn opening_a_non_default_output_device_by_id_succeeds_without_fallback() {
    let cell = OnceLock::new();
    let (_open, negotiated) =
        super::super::stream::open_negotiated_output::<FakeMultiDeviceOutputBackend>(
            DeviceOpenRequest {
                force_default_period: false,
                requested_buffer_frames: Some(256),
                exclusive: false,
                requested_output_device: Some(RequestedAudioDevice {
                    id: "out-usb".to_string(),
                    name: Some("USB Interface Out".to_string()),
                }),
                preferred_sample_rate: None,
            },
            &cell,
        )
        .expect("non-default output device opens");

    assert_eq!(negotiated.device_id.as_deref(), Some("out-usb"));
    assert_eq!(negotiated.device_name.as_deref(), Some("USB Interface Out"));
    assert_eq!(negotiated.fallback_notice, None);
}

#[test]
fn missing_or_refusing_output_device_falls_back_to_default_with_notice() {
    for (id, name, expected_reason) in [
        (
            "out-gone",
            Some("Unplugged DAC"),
            OutputFallbackReason::DeviceMissing,
        ),
        (
            "out-broken",
            Some("Broken Interface"),
            OutputFallbackReason::OpenFailed,
        ),
    ] {
        let cell = OnceLock::new();
        let (_open, negotiated) =
            super::super::stream::open_negotiated_output::<FakeMultiDeviceOutputBackend>(
                DeviceOpenRequest {
                    force_default_period: false,
                    requested_buffer_frames: Some(256),
                    exclusive: false,
                    requested_output_device: Some(RequestedAudioDevice {
                        id: id.to_string(),
                        name: name.map(ToString::to_string),
                    }),
                    preferred_sample_rate: None,
                },
                &cell,
            )
            .expect("fallback opens default output");

        assert_eq!(negotiated.device_id.as_deref(), Some("out-default"));
        assert_eq!(negotiated.device_name.as_deref(), Some("Built-in Output"));
        assert_eq!(
            negotiated.fallback_notice,
            Some(OutputDeviceFallbackNotice {
                requested_device_id: id.to_string(),
                requested_device_name: name.map(ToString::to_string),
                granted_device_id: Some("out-default".to_string()),
                granted_device_name: Some("Built-in Output".to_string()),
                reason: expected_reason,
            })
        );
    }
}

#[test]
fn attach_capture_opens_specific_input_device_and_names_missing_device() {
    OPENED_INPUT_DEVICE_IDS.with(|ids| ids.borrow_mut().clear());

    let (tx, _rx) = engine_event_channel();
    let sink = super::super::stream::stream_error_sink(
        StreamSide::Input,
        tx,
        super::super::new_output_stream_fault_slot(),
    );

    let opened = super::super::capture::attach_capture::<FakeMultiDeviceInputBackend>(
        48_000.0,
        Some(RequestedAudioDevice {
            id: "in-usb".to_string(),
            name: Some("USB Mic".to_string()),
        }),
        sink,
        super::super::new_input_latency_slot(),
        RetrospectiveWriter::inert(),
    );
    assert!(opened.is_ok(), "requested input device opens");
    OPENED_INPUT_DEVICE_IDS.with(|ids| assert_eq!(&*ids.borrow(), &["in-usb".to_string()]));

    let (tx_missing, _rx_missing) = engine_event_channel();
    let sink_missing = super::super::stream::stream_error_sink(
        StreamSide::Input,
        tx_missing,
        super::super::new_output_stream_fault_slot(),
    );
    let refusal = super::super::capture::attach_capture::<FakeMultiDeviceInputBackend>(
        48_000.0,
        Some(RequestedAudioDevice {
            id: "in-missing".to_string(),
            name: Some("Missing Mic".to_string()),
        }),
        sink_missing,
        super::super::new_input_latency_slot(),
        RetrospectiveWriter::inert(),
    )
    .err()
    .expect("missing input device must refuse");

    assert_eq!(refusal, InputOpenRefusal::RequestedDeviceNotFound);
    assert_eq!(
        refusal.stream_error_kind(),
        StreamErrorKind::DeviceNotAvailable
    );
    OPENED_INPUT_DEVICE_IDS.with(|ids| {
        assert_eq!(
            &*ids.borrow(),
            &["in-usb".to_string(), "in-missing".to_string()]
        )
    });
}

#[test]
fn clock_drift_warning_flags_separate_devices_with_macos_aggregate_hint() {
    let macos_warning = assess_clock_drift_warning(
        Some("out-usb"),
        Some("USB Out"),
        Some("in-mic"),
        Some("USB Mic"),
        true,
    )
    .expect("separate devices warn on macOS");
    assert_eq!(
        macos_warning.aggregate_device_hint.as_deref(),
        Some(MACOS_AGGREGATE_DEVICE_HINT)
    );

    let non_macos_warning = assess_clock_drift_warning(
        Some("out-usb"),
        Some("USB Out"),
        Some("in-mic"),
        Some("USB Mic"),
        false,
    )
    .expect("separate devices warn off macOS");
    assert_eq!(non_macos_warning.aggregate_device_hint, None);

    assert_eq!(
        assess_clock_drift_warning(
            Some("shared-interface"),
            Some("Interface"),
            Some("shared-interface"),
            Some("Interface"),
            true,
        ),
        None
    );
    assert_eq!(
        assess_clock_drift_warning(None, None, Some("in-mic"), Some("Mic"), true),
        None
    );
    assert_eq!(
        assess_clock_drift_warning(Some("out"), Some("Out"), Some("   "), None, true),
        None
    );
}
