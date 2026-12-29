use super::errors::ProviderGatewayError;
use super::protocol::{
    ProviderGatewayEvent, ANTHROPIC_ADAPTER_ID, CANCELLATION_TOMBSTONE_TTL,
    MAX_CANCELLATION_ENTRIES, MAX_RESPONSE_BODY_BYTES, MAX_RESPONSE_EVENTS,
    MAX_RESPONSE_EVENT_BYTES,
};
use super::sessions::{
    ProviderCredentialSession, ProviderGatewayCancellation, ProviderGatewayState,
};
use super::validation::{
    compile_request_url, parse_canonical_origin, resolve_provider_gateway_operation,
    validate_request_body, validate_request_id, validate_resolved_addresses, validate_session_id,
};
use crate::events::EventStream;
use futures_util::StreamExt;
use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::time::Instant;
use tokio::sync::watch;

pub(crate) fn build_provider_transport(
    host: &str,
    addresses: &[SocketAddr],
) -> Result<reqwest::Client, ProviderGatewayError> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(host, addresses)
        .build()
        .map_err(|_| ProviderGatewayError::TransportUnavailable)
}

pub(crate) async fn register_cancellation(
    state: &ProviderGatewayState,
    request_id: &str,
    session_id: &str,
) -> Result<watch::Receiver<bool>, ProviderGatewayError> {
    let mut cancellations = state.cancellations.lock().await;
    prune_cancellation_tombstones(&mut cancellations);
    if let Some(existing) = cancellations.get(request_id) {
        if existing.registered {
            return Err(ProviderGatewayError::RequestIdActive);
        }
    }
    if let Some(existing) = cancellations.get_mut(request_id) {
        existing.registered = true;
        existing.session_id = Some(session_id.to_string());
        return Ok(existing.sender.subscribe());
    }
    evict_oldest_cancellation_tombstone_if_full(&mut cancellations);
    if cancellations.len() >= MAX_CANCELLATION_ENTRIES {
        return Err(ProviderGatewayError::TooManyCancellations);
    }
    let (sender, receiver) = watch::channel(false);
    cancellations.insert(
        request_id.to_string(),
        ProviderGatewayCancellation {
            sender,
            registered: true,
            session_id: Some(session_id.to_string()),
            created_at: Instant::now(),
        },
    );
    Ok(receiver)
}

pub(crate) async fn admit_provider_gateway_request(
    state: &ProviderGatewayState,
    request_id: &str,
    session_id: &str,
) -> Result<(ProviderCredentialSession, watch::Receiver<bool>), ProviderGatewayError> {
    let sessions = state.sessions.lock().await;
    let session = sessions
        .get(session_id)
        .cloned()
        .ok_or(ProviderGatewayError::SessionUnavailable)?;
    let cancellation = register_cancellation(state, request_id, session_id).await?;
    drop(sessions);
    Ok((session, cancellation))
}

pub(crate) fn prune_cancellation_tombstones(
    cancellations: &mut HashMap<String, ProviderGatewayCancellation>,
) {
    cancellations.retain(|_, cancellation| {
        cancellation.registered || cancellation.created_at.elapsed() < CANCELLATION_TOMBSTONE_TTL
    });
}

pub(crate) fn evict_oldest_cancellation_tombstone_if_full(
    cancellations: &mut HashMap<String, ProviderGatewayCancellation>,
) {
    if cancellations.len() < MAX_CANCELLATION_ENTRIES {
        return;
    }
    let oldest_request_id = cancellations
        .iter()
        .filter(|(_, cancellation)| !cancellation.registered)
        .min_by_key(|(_, cancellation)| cancellation.created_at)
        .map(|(request_id, _)| request_id.clone());
    if let Some(request_id) = oldest_request_id {
        cancellations.remove(&request_id);
    }
}

pub(crate) async fn request_cancellation(
    state: &ProviderGatewayState,
    request_id: &str,
) -> Result<(), ProviderGatewayError> {
    let mut cancellations = state.cancellations.lock().await;
    prune_cancellation_tombstones(&mut cancellations);
    if let Some(cancellation) = cancellations.get(request_id) {
        cancellation.sender.send_replace(true);
        return Ok(());
    }
    evict_oldest_cancellation_tombstone_if_full(&mut cancellations);
    if cancellations.len() >= MAX_CANCELLATION_ENTRIES {
        return Err(ProviderGatewayError::TooManyCancellations);
    }
    cancellations.insert(
        request_id.to_string(),
        ProviderGatewayCancellation {
            sender: watch::channel(true).0,
            registered: false,
            session_id: None,
            created_at: Instant::now(),
        },
    );
    Ok(())
}

pub(crate) async fn wait_for_cancellation(cancellation: &mut watch::Receiver<bool>) {
    if *cancellation.borrow() {
        return;
    }
    while cancellation.changed().await.is_ok() {
        if *cancellation.borrow() {
            return;
        }
    }
}

pub(crate) async fn await_provider_step_or_cancellation<T>(
    cancellation: &mut watch::Receiver<bool>,
    operation: impl Future<Output = Result<T, ProviderGatewayError>>,
) -> Result<T, ProviderGatewayError> {
    tokio::select! {
        biased;
        _ = wait_for_cancellation(cancellation) => {
            Err(ProviderGatewayError::Cancelled)
        }
        result = operation => result,
    }
}

pub async fn cancel_provider_gateway_request(
    request_id: String,
    state: &ProviderGatewayState,
) -> Result<(), String> {
    validate_request_id(&request_id).map_err(|error| error.to_string())?;
    request_cancellation(state, &request_id)
        .await
        .map_err(|error| error.to_string())
}

pub async fn provider_gateway_request(
    request_id: String,
    session_id: String,
    operation: String,
    body: Option<String>,
    on_event: &dyn EventStream<ProviderGatewayEvent>,
    state: &ProviderGatewayState,
) -> Result<(), String> {
    relay_provider_gateway_request(request_id, session_id, operation, body, on_event, state)
        .await
        .map_err(|error| error.to_string())
}

pub(crate) async fn relay_provider_gateway_request(
    request_id: String,
    session_id: String,
    operation: String,
    body: Option<String>,
    on_event: &dyn EventStream<ProviderGatewayEvent>,
    state: &ProviderGatewayState,
) -> Result<(), ProviderGatewayError> {
    validate_request_id(&request_id)?;
    validate_session_id(&session_id)?;
    let (session, mut cancellation) =
        admit_provider_gateway_request(state, &request_id, &session_id).await?;
    let result = async {
        validate_request_body(body.as_deref())?;
        let (origin_url, host, port) = parse_canonical_origin(&session.origin)?;
        let (method, path) =
            resolve_provider_gateway_operation(session.adapter_id.as_str(), operation.as_str())?;
        let request_url = compile_request_url(&origin_url, path)?;

        let resolved_addresses = await_provider_step_or_cancellation(&mut cancellation, async {
            tokio::net::lookup_host((host.as_str(), port))
                .await
                .map_err(|_| ProviderGatewayError::DnsLookupFailed)
        })
        .await?;
        let mut addresses: Vec<SocketAddr> = resolved_addresses.collect();
        addresses.sort_unstable();
        addresses.dedup();
        validate_resolved_addresses(&addresses)?;

        let client = build_provider_transport(&host, &addresses)?;
        let mut request = client
            .request(method, request_url)
            .header("Accept", "application/json, text/event-stream");
        if !session.api_key.is_empty() {
            request = if session.adapter_id == ANTHROPIC_ADAPTER_ID {
                request
                    .header("anthropic-version", "2023-06-01")
                    .header("x-api-key", session.api_key.as_str())
            } else {
                request.bearer_auth(session.api_key.as_str())
            };
        }
        if let Some(body) = body {
            request = request
                .header("Content-Type", "application/json")
                .body(body);
        }

        let response = tokio::select! {
            biased;
            _ = wait_for_cancellation(&mut cancellation) => {
                return Err(ProviderGatewayError::Cancelled);
            }
            response = request.send() => {
                response.map_err(|_| ProviderGatewayError::RequestFailed)?
            }
        };
        let status = response.status().as_u16();
        let mut sequence = 0u32;
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(ToString::to_string);
        on_event
            .send(ProviderGatewayEvent::ResponseStart {
                request_id: request_id.clone(),
                sequence,
                status,
                content_type,
            })
            .map_err(|_| ProviderGatewayError::ResponseChannelClosed)?;
        sequence += 1;

        if !(200..300).contains(&status) {
            on_event
                .send(ProviderGatewayEvent::Done {
                    request_id: request_id.clone(),
                    sequence,
                })
                .map_err(|_| ProviderGatewayError::ResponseChannelClosed)?;
            return Ok(());
        }

        let mut response_bytes = 0usize;
        let mut stream = response.bytes_stream();
        loop {
            let next = tokio::select! {
                biased;
                _ = wait_for_cancellation(&mut cancellation) => {
                    return Err(ProviderGatewayError::Cancelled);
                }
                next = stream.next() => next,
            };
            let Some(chunk) = next else {
                break;
            };
            let chunk = chunk.map_err(|_| ProviderGatewayError::ResponseStreamFailed)?;
            response_bytes = response_bytes
                .checked_add(chunk.len())
                .ok_or(ProviderGatewayError::ResponseTooLarge)?;
            if response_bytes > MAX_RESPONSE_BODY_BYTES {
                return Err(ProviderGatewayError::ResponseTooLarge);
            }
            for event_chunk in chunk.chunks(MAX_RESPONSE_EVENT_BYTES) {
                if sequence >= MAX_RESPONSE_EVENTS {
                    return Err(ProviderGatewayError::TooManyResponseEvents);
                }
                on_event
                    .send(ProviderGatewayEvent::BodyChunk {
                        request_id: request_id.clone(),
                        sequence,
                        bytes: event_chunk.to_vec(),
                    })
                    .map_err(|_| ProviderGatewayError::ResponseChannelClosed)?;
                sequence += 1;
            }
        }
        if sequence >= MAX_RESPONSE_EVENTS {
            return Err(ProviderGatewayError::TooManyResponseEvents);
        }
        on_event
            .send(ProviderGatewayEvent::Done {
                request_id: request_id.clone(),
                sequence,
            })
            .map_err(|_| ProviderGatewayError::ResponseChannelClosed)?;
        Ok(())
    }
    .await;
    state.cancellations.lock().await.remove(&request_id);
    result
}
