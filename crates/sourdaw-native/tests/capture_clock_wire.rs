//! Pins the hand-maintained native capture-clock wire representation.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests assert by unwrapping and fail by panicking"
)]

use daw_engine::{CaptureClockQuality, CaptureClockSnapshot};
use sourdaw_native::commands::engine_transport::{
    EngineCaptureClock, EngineCaptureClockQuality, EngineTransportPosition,
};

#[test]
fn capture_clock_conversion_and_transport_json_keep_the_wire_contract() {
    for (quality, quality_wire) in [
        (CaptureClockQuality::Estimated, "estimated"),
        (CaptureClockQuality::Degraded, "degraded"),
    ] {
        let snapshot = CaptureClockSnapshot {
            epoch: 41,
            stream_epoch: 9,
            sample_rate: 44_100.0,
            presentation_seconds: 73.125,
            quality,
            uncertainty_seconds: Some(0.00025),
        };
        let position = EngineTransportPosition {
            capture_clock: Some(EngineCaptureClock::from(snapshot)),
            ..EngineTransportPosition::default()
        };

        let wire = serde_json::to_value(position).expect("position should serialize");

        assert_eq!(
            wire["captureClock"],
            serde_json::json!({
                "epoch": 41,
                "streamEpoch": 9,
                "sampleRate": 44100.0,
                "presentationSeconds": 73.125,
                "quality": quality_wire,
                "uncertaintySeconds": 0.00025
            })
        );

        let decoded: EngineTransportPosition =
            serde_json::from_value(wire).expect("position should deserialize");
        assert_eq!(
            decoded.capture_clock,
            Some(EngineCaptureClock {
                epoch: 41,
                stream_epoch: 9,
                sample_rate: 44_100.0,
                presentation_seconds: 73.125,
                quality: match quality {
                    CaptureClockQuality::Estimated => EngineCaptureClockQuality::Estimated,
                    CaptureClockQuality::Degraded => EngineCaptureClockQuality::Degraded,
                },
                uncertainty_seconds: Some(0.00025),
            })
        );
    }

    let unavailable = EngineTransportPosition::default();
    let mut wire = serde_json::to_value(unavailable).expect("position should serialize");
    assert_eq!(wire["captureClock"], serde_json::Value::Null);
    let decoded: EngineTransportPosition =
        serde_json::from_value(wire.clone()).expect("position should deserialize");
    assert_eq!(decoded.capture_clock, None);

    wire.as_object_mut()
        .expect("position payload should be an object")
        .remove("captureClock");
    let decoded: EngineTransportPosition =
        serde_json::from_value(wire).expect("position without a clock should deserialize");
    assert_eq!(decoded.capture_clock, None);
}
