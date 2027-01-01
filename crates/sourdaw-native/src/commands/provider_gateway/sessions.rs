use super::errors::ProviderGatewayError;
use super::protocol::{
    ANTHROPIC_ADAPTER_ID, MAX_API_KEY_BYTES, MAX_CREDENTIAL_SESSIONS, OPENAI_ORIGIN,
};
use super::validation::{
    validate_adapter, validate_credential, validate_credential_binding, validate_session_id,
};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{watch, Mutex};
use uuid::Uuid;
use zeroize::Zeroizing;

pub(crate) struct ProviderGatewayCancellation {
    pub(crate) sender: watch::Sender<bool>,
    pub(crate) registered: bool,
    pub(crate) session_id: Option<String>,
    pub(crate) created_at: Instant,
}

#[derive(Clone)]
pub(crate) struct ProviderCredentialSession {
    pub(crate) adapter_id: String,
    pub(crate) origin: String,
    pub(crate) api_key: Zeroizing<String>,
}

#[derive(Default)]
pub struct ProviderGatewayState {
    pub(crate) cancellations: Arc<Mutex<HashMap<String, ProviderGatewayCancellation>>>,
    pub(crate) sessions: Arc<Mutex<HashMap<String, ProviderCredentialSession>>>,
}

pub async fn open_provider_gateway_session(
    adapter_id: String,
    origin: String,
    credential_source: String,
    credential: Zeroizing<String>,
    state: &ProviderGatewayState,
) -> Result<String, String> {
    open_validated_provider_gateway_session(
        adapter_id,
        origin,
        credential_source,
        credential,
        state,
    )
    .await
    .map_err(|error| error.to_string())
}

pub(crate) async fn open_validated_provider_gateway_session(
    adapter_id: String,
    origin: String,
    credential_source: String,
    credential: Zeroizing<String>,
    state: &ProviderGatewayState,
) -> Result<String, ProviderGatewayError> {
    validate_adapter(&adapter_id, &origin)?;
    validate_credential_binding(&adapter_id, &origin, &credential_source)?;
    validate_credential(&credential_source, &credential)?;
    open_provider_gateway_session_with_credential(adapter_id, origin, credential, state).await
}

pub(crate) async fn open_provider_gateway_session_with_credential(
    adapter_id: String,
    origin: String,
    api_key: Zeroizing<String>,
    state: &ProviderGatewayState,
) -> Result<String, ProviderGatewayError> {
    validate_adapter(&adapter_id, &origin)?;
    if api_key.len() > MAX_API_KEY_BYTES
        || ((adapter_id == ANTHROPIC_ADAPTER_ID || origin == OPENAI_ORIGIN) && api_key.is_empty())
    {
        return Err(ProviderGatewayError::InvalidCredential);
    }
    let mut sessions = state.sessions.lock().await;
    if sessions.len() >= MAX_CREDENTIAL_SESSIONS {
        return Err(ProviderGatewayError::TooManySessions);
    }
    let session_id = format!("provider-session-{}", Uuid::new_v4().simple());
    sessions.insert(
        session_id.clone(),
        ProviderCredentialSession {
            adapter_id,
            origin,
            api_key,
        },
    );
    Ok(session_id)
}

pub async fn close_provider_gateway_session(
    session_id: String,
    state: &ProviderGatewayState,
) -> Result<(), String> {
    validate_session_id(&session_id).map_err(|error| error.to_string())?;
    state.sessions.lock().await.remove(&session_id);
    let cancellations = state.cancellations.lock().await;
    for cancellation in cancellations.values() {
        if cancellation.session_id.as_deref() == Some(session_id.as_str()) {
            cancellation.sender.send_replace(true);
        }
    }
    Ok(())
}
