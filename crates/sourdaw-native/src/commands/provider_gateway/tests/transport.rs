use super::super::errors::*;
use super::super::protocol::*;
use super::super::sessions::*;
use super::super::transport::*;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

#[tokio::test]
async fn provider_gateway_rejects_duplicate_live_request_ids() {
    let state = ProviderGatewayState::default();
    let _first = register_cancellation(&state, "duplicate-live", "session-a")
        .await
        .expect("first registration");

    assert!(register_cancellation(&state, "duplicate-live", "session-a")
        .await
        .is_err());
}

#[tokio::test]
async fn provider_gateway_tombstones_cannot_exhaust_live_registration() {
    let state = ProviderGatewayState::default();
    for index in 0..=MAX_CANCELLATION_ENTRIES {
        request_cancellation(&state, &format!("late-cancel-{index}"))
            .await
            .expect("bounded late cancellation");
    }
    let tombstone_count = state
        .cancellations
        .lock()
        .await
        .values()
        .filter(|cancellation| !cancellation.registered)
        .count();
    assert_eq!(tombstone_count, MAX_CANCELLATION_ENTRIES);

    assert!(register_cancellation(&state, "new-live", "session-a")
        .await
        .is_ok());
}

#[tokio::test]
async fn provider_gateway_expires_unknown_tombstones_but_preserves_the_matching_race() {
    let state = ProviderGatewayState::default();
    request_cancellation(&state, "expired")
        .await
        .expect("initial tombstone");
    state
        .cancellations
        .lock()
        .await
        .get_mut("expired")
        .expect("stored tombstone")
        .created_at = Instant::now() - (CANCELLATION_TOMBSTONE_TTL + Duration::from_secs(1));

    let expired_receiver = register_cancellation(&state, "expired", "session-a")
        .await
        .expect("expired tombstone must not cancel a reused ID");
    assert!(!*expired_receiver.borrow());

    request_cancellation(&state, "pre-registration")
        .await
        .expect("pre-registration cancellation");
    let receiver = register_cancellation(&state, "pre-registration", "session-a")
        .await
        .expect("matching registration consumes tombstone");
    assert!(*receiver.borrow());
}

#[tokio::test]
async fn provider_gateway_cancels_a_stalled_admission_step() {
    let (sender, mut receiver) = tokio::sync::watch::channel(false);
    let cancellation = async {
        tokio::task::yield_now().await;
        sender.send_replace(true);
    };
    let admission = await_provider_step_or_cancellation(
        &mut receiver,
        std::future::pending::<Result<(), ProviderGatewayError>>(),
    );

    let (result, ()) = tokio::join!(admission, cancellation);
    let error = result.expect_err("stalled admission must cancel");
    assert_eq!(error, ProviderGatewayError::Cancelled);
    assert_eq!(error.to_string(), "Provider gateway request was cancelled");
}

#[tokio::test]
async fn provider_gateway_transport_never_follows_redirects() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("redirect listener");
    let address = listener.local_addr().expect("listener address");
    let port = address.port();
    let connections = Arc::new(AtomicUsize::new(0));
    let served = Arc::clone(&connections);
    // Bounded so a client that never reconnects cannot leave the thread accepting forever.
    let redirector = std::thread::spawn(move || {
        for stream in listener.incoming().take(2) {
            let Ok(mut stream) = stream else {
                break;
            };
            served.fetch_add(1, Ordering::SeqCst);
            let mut request = [0u8; 1024];
            let _ = stream.read(&mut request);
            let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port}/next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .as_bytes(),
                );
            let _ = stream.flush();
        }
    });

    let client = build_provider_transport("provider.test", &[address]).expect("provider transport");
    let response = client
        .get(format!("http://provider.test:{port}/"))
        .send()
        .await
        .expect("the redirect must be returned rather than followed");

    assert_eq!(response.status().as_u16(), 302);
    assert_eq!(connections.load(Ordering::SeqCst), 1);

    // Release the second bounded accept so the listener thread can finish.
    drop(std::net::TcpStream::connect(address));
    redirector.join().expect("listener thread");
}

#[tokio::test]
async fn provider_gateway_relays_stream_with_many_chunks_without_exceeding_event_limit() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("chunk server listener");
    let address = listener.local_addr().expect("listener address");
    let port = address.port();

    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("client connection");
        let mut request = [0u8; 1024];
        let _ = stream.read(&mut request);
        let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        stream.write_all(header.as_bytes()).expect("write headers");
        let _ = stream.set_nodelay(true);
        // Send 1000 small chunks:
        for i in 0..1000 {
            let payload = format!("data: {{\"count\":{i}}}\n\n");
            let chunk = format!("{:x}\r\n{}\r\n", payload.len(), payload);
            stream.write_all(chunk.as_bytes()).expect("write chunk");
            stream.flush().expect("flush chunk");
            std::thread::sleep(std::time::Duration::from_micros(50));
        }
        // Final zero-length chunk:
        stream.write_all(b"0\r\n\r\n").expect("write end chunk");
        stream.flush().expect("flush end");
    });

    let state = ProviderGatewayState::default();
    let session_id = open_provider_gateway_session(
        OPENAI_ADAPTER_ID.to_string(),
        format!("http://127.0.0.1:{port}"),
        "openai-compatible".to_string(),
        Zeroizing::new("sk-fixture".to_string()),
        &state,
    )
    .await
    .expect("session open");

    let on_event = crate::events::RecordingEventStream::new();
    let result = provider_gateway_request(
        "req-chunks-1".to_string(),
        session_id,
        "request".to_string(),
        Some("{}".to_string()),
        &on_event,
        &state,
    )
    .await;

    server.join().expect("server thread");
    assert!(
        result.is_ok(),
        "expected request to succeed, got {result:?}"
    );

    let events = on_event.take();
    // 1 ResponseStart + 1000 BodyChunk + 1 Done = 1002 events
    assert_eq!(events.len(), 1002);
    assert!(matches!(
        events.first(),
        Some(ProviderGatewayEvent::ResponseStart { .. })
    ));
    assert!(matches!(
        events.last(),
        Some(ProviderGatewayEvent::Done { .. })
    ));
}
