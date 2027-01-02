use std::cell::Cell;
use std::sync::OnceLock;

use crate::device::{
    select_supported_sample_rate, CaptureFn, DeviceOpenRequest, InputBackend, InputOpenRefusal,
    InputOpenRequest, NegotiatedInput, NegotiatedOutput, OpenInput, OpenOutput, OutputBackend,
    OutputDeviceError, PreparedInput, RenderFn, StreamErrorFn,
};

const SUPPORTED_RATES: [u32; 3] = [44_100, 48_000, 96_000];
const DEFAULT_OUTPUT_RATE: u32 = 48_000;

struct FakeRateOutputBackend;
struct FakeRateOpenOutput(NegotiatedOutput);

impl OutputBackend for FakeRateOutputBackend {
    type Open = FakeRateOpenOutput;

    fn open_default_output(request: DeviceOpenRequest) -> Result<Self::Open, OutputDeviceError> {
        let rate = select_supported_sample_rate(request.preferred_sample_rate, &SUPPORTED_RATES)
            .unwrap_or(DEFAULT_OUTPUT_RATE);
        Ok(FakeRateOpenOutput(NegotiatedOutput {
            sample_rate: rate as f32,
            channels: 2,
            granted_buffer_frames: request.requested_buffer_frames,
            supported_buffer_size_range: None,
            device_id: Some("fake-out".to_string()),
            device_name: Some("Fake Rate Output".to_string()),
            fallback_notice: None,
            supported_sample_rates: SUPPORTED_RATES.to_vec(),
        }))
    }
}

impl OpenOutput for FakeRateOpenOutput {
    type Stream = ();

    fn negotiated(&self) -> NegotiatedOutput {
        self.0.clone()
    }

    fn start(
        self,
        _render: RenderFn,
        _on_error: StreamErrorFn,
    ) -> Result<Self::Stream, OutputDeviceError> {
        Ok(())
    }
}

thread_local! {
    static FAKE_INPUT_RATE: Cell<f32> = const { Cell::new(96_000.0) };
}

struct FakeRateInputBackend;
struct FakeRateOpenInput(NegotiatedInput);

impl InputBackend for FakeRateInputBackend {
    type Open = FakeRateOpenInput;

    fn open_default_input(_request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
        Ok(FakeRateOpenInput(NegotiatedInput {
            sample_rate: FAKE_INPUT_RATE.with(Cell::get),
            channels: 2,
            period_frames: 512,
            device_id: Some("fake-in".to_string()),
            device_name: Some("Fake Rate Input".to_string()),
        }))
    }
}

impl OpenInput for FakeRateOpenInput {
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

fn open_fake_rate_output(preferred_sample_rate: Option<u32>) -> NegotiatedOutput {
    let cell = OnceLock::new();
    let (_open, negotiated) =
        super::super::stream::open_negotiated_output::<FakeRateOutputBackend>(
            DeviceOpenRequest {
                force_default_period: false,
                requested_buffer_frames: None,
                exclusive: false,
                requested_output_device: None,
                preferred_sample_rate,
            },
            &cell,
        )
        .expect("fake rate output opens");
    negotiated
}

#[test]
fn select_supported_sample_rate_accepts_supported_nonzero_rates_only() {
    assert_eq!(select_supported_sample_rate(None, &SUPPORTED_RATES), None);
    assert_eq!(
        select_supported_sample_rate(Some(0), &SUPPORTED_RATES),
        None
    );
    assert_eq!(
        select_supported_sample_rate(Some(44_100), &SUPPORTED_RATES),
        Some(44_100)
    );
    assert_eq!(
        select_supported_sample_rate(Some(96_000), &SUPPORTED_RATES),
        Some(96_000)
    );
    assert_eq!(
        select_supported_sample_rate(Some(192_000), &SUPPORTED_RATES),
        None
    );
    assert_eq!(select_supported_sample_rate(Some(48_000), &[]), None);
}

#[test]
fn output_backend_honors_supported_sample_rates_and_falls_back_cleanly() {
    let default_open = open_fake_rate_output(None);
    assert_eq!(default_open.sample_rate, 48_000.0);
    assert_eq!(default_open.supported_sample_rates, SUPPORTED_RATES);

    let opened_44k = open_fake_rate_output(Some(44_100));
    assert_eq!(opened_44k.sample_rate, 44_100.0);

    let opened_96k = open_fake_rate_output(Some(96_000));
    assert_eq!(opened_96k.sample_rate, 96_000.0);

    let unsupported = open_fake_rate_output(Some(192_000));
    assert_eq!(unsupported.sample_rate, 48_000.0);

    let zero = open_fake_rate_output(Some(0));
    assert_eq!(zero.sample_rate, 48_000.0);
}

#[test]
fn input_admission_accepts_matching_96k_and_refuses_mismatched_rate() {
    let request = InputOpenRequest {
        engine_sample_rate: 96_000.0,
        requested_input_device: None,
    };

    FAKE_INPUT_RATE.with(|rate| rate.set(96_000.0));
    let matching = FakeRateInputBackend::open_default_input(request.clone()).expect("opens");
    let prepared = PreparedInput::new(matching, request.clone()).expect("96 kHz input accepted");
    assert_eq!(prepared.negotiated().sample_rate, 96_000.0);

    FAKE_INPUT_RATE.with(|rate| rate.set(48_000.0));
    let mismatched = FakeRateInputBackend::open_default_input(request.clone()).expect("opens");
    let refusal = match PreparedInput::new(mismatched, request) {
        Ok(_) => panic!("48 kHz input must be refused on a 96 kHz engine"),
        Err(refusal) => refusal,
    };
    assert_eq!(
        refusal,
        InputOpenRefusal::SampleRateMismatch {
            device_hz: 48_000,
            engine_hz: 96_000,
        }
    );
}
