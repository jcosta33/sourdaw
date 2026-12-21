use super::super::protocol::*;

#[test]
fn provider_gateway_serializes_correlated_stream_events() {
    assert_eq!(
        serde_json::to_value(ProviderGatewayEvent::BodyChunk {
            request_id: "request-1".to_string(),
            sequence: 2,
            bytes: vec![1, 2, 3],
        })
        .expect("provider gateway event must serialize"),
        serde_json::json!({
            "event": "body-chunk",
            "data": { "requestId": "request-1", "sequence": 2, "bytes": [1, 2, 3] }
        })
    );
}
