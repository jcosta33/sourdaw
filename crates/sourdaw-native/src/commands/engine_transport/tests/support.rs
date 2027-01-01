use super::super::{
    LoopRegionPayload, TempoSegmentPayload, TimeSignatureSegmentPayload, TransportMapsPayload,
};

pub(super) fn maps_payload() -> TransportMapsPayload {
    TransportMapsPayload {
        tempo: vec![
            TempoSegmentPayload {
                start_seconds: 0.0,
                beats_per_minute: 120.0,
            },
            TempoSegmentPayload {
                start_seconds: 2.0,
                beats_per_minute: 90.0,
            },
        ],
        time_signature: vec![TimeSignatureSegmentPayload {
            start_seconds: 0.0,
            numerator: 7,
            denominator: 8,
        }],
        loop_region: Some(LoopRegionPayload {
            enabled: true,
            start_seconds: 1.0,
            end_seconds: 3.0,
            authored_bounds: None,
        }),
    }
}
