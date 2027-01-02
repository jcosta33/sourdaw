use std::cell::{Cell, RefCell};
use std::sync::OnceLock;

use crate::device::{
    select_supported_sample_rate, CaptureFn, DeviceOpenRequest, InputBackend, InputOpenRefusal,
    InputOpenRequest, NegotiatedInput, NegotiatedOutput, OpenInput, OpenOutput, OutputBackend,
    OutputDeviceError, PreparedInput, RenderFn, StreamErrorFn,
};
use crate::engine_handle::spawn_with_rate_fallback;

const SUPPORTED_RATES: [u32; 3] = [44_100, 48_000, 96_000];
const DEFAULT_OUTPUT_RATE: u32 = 48_000;

thread_local! {
    static RECORDED_OUTPUT_REQUESTS: RefCell<Vec<DeviceOpenRequest>> = const { RefCell::new(Vec::new()) };
}

struct FakeRateOutputBackend;
struct FakeRateOpenOutput(NegotiatedOutput);

impl OutputBackend for FakeRateOutputBackend {
    type Open = FakeRateOpenOutput;

    fn open_default_output(request: DeviceOpenRequest) -> Result<Self::Open, OutputDeviceError> {
        RECORDED_OUTPUT_REQUESTS.with(|requests| requests.borrow_mut().push(request.clone()));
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
fn spawn_with_rate_fallback_retries_without_preferred_rate_and_preserves_request() {
    #[derive(Debug, PartialEq, Eq)]
    struct StubHandle {
        granted_rate: u32,
        requested_rate: Option<u32>,
    }

    let mut primary_attempts = Vec::new();
    let ok_handle = spawn_with_rate_fallback(
        Some(96_000),
        |rate| {
            primary_attempts.push(rate);
            Ok::<_, &'static str>(StubHandle {
                granted_rate: rate.unwrap_or(48_000),
                requested_rate: rate,
            })
        },
        |handle, requested| handle.requested_rate = Some(requested),
    )
    .expect("primary attempt succeeds");
    assert_eq!(primary_attempts, vec![Some(96_000)]);
    assert_eq!(
        ok_handle,
        StubHandle {
            granted_rate: 96_000,
            requested_rate: Some(96_000),
        }
    );

    let mut fallback_attempts = Vec::new();
    let fallback_handle = spawn_with_rate_fallback(
        Some(96_000),
        |rate| {
            fallback_attempts.push(rate);
            match rate {
                Some(_) => Err("rate rejected"),
                None => Ok(StubHandle {
                    granted_rate: 48_000,
                    requested_rate: None,
                }),
            }
        },
        |handle, requested| handle.requested_rate = Some(requested),
    )
    .expect("fallback attempt succeeds");
    assert_eq!(fallback_attempts, vec![Some(96_000), None]);
    assert_eq!(
        fallback_handle,
        StubHandle {
            granted_rate: 48_000,
            requested_rate: Some(96_000),
        }
    );

    let mut unrequested_attempts = Vec::new();
    let err = spawn_with_rate_fallback(
        None,
        |rate| {
            unrequested_attempts.push(rate);
            Err::<StubHandle, _>("device failed")
        },
        |_, _| panic!("mark_requested must not run on error"),
    )
    .expect_err("no retry when preferred_sample_rate is None");
    assert_eq!(err, "device failed");
    assert_eq!(unrequested_attempts, vec![None]);
}

#[test]
fn open_negotiated_output_forwards_preferred_sample_rate_and_reports_supported_rates() {
    RECORDED_OUTPUT_REQUESTS.with(|requests| requests.borrow_mut().clear());

    for (preferred, expected_granted) in [
        (None, 48_000.0),
        (Some(44_100), 44_100.0),
        (Some(96_000), 96_000.0),
        (Some(192_000), 48_000.0),
        (Some(0), 48_000.0),
    ] {
        let cell = OnceLock::new();
        let (_open, negotiated) =
            super::super::stream::open_negotiated_output::<FakeRateOutputBackend>(
                DeviceOpenRequest {
                    force_default_period: false,
                    requested_buffer_frames: None,
                    exclusive: false,
                    requested_output_device: None,
                    preferred_sample_rate: preferred,
                },
                &cell,
            )
            .expect("fake rate output opens");

        assert_eq!(negotiated.sample_rate, expected_granted);
        assert_eq!(negotiated.supported_sample_rates, SUPPORTED_RATES);
        assert_eq!(cell.get().cloned(), Some(negotiated));
    }

    let recorded_rates: Vec<Option<u32>> = RECORDED_OUTPUT_REQUESTS.with(|requests| {
        requests
            .borrow()
            .iter()
            .map(|req| req.preferred_sample_rate)
            .collect()
    });
    assert_eq!(
        recorded_rates,
        vec![None, Some(44_100), Some(96_000), Some(192_000), Some(0)]
    );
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
