use super::super::protocol::*;
use super::super::sessions::*;
use super::super::transport::admit_provider_gateway_request;
use zeroize::Zeroizing;

#[tokio::test]
async fn credential_sessions_are_opaque_bounded_and_revocable() {
    let state = ProviderGatewayState::default();
    let session_id = open_provider_gateway_session_with_credential(
        OPENAI_ADAPTER_ID.to_string(),
        "https://api.example.com".to_string(),
        Zeroizing::new("secret".to_string()),
        &state,
    )
    .await
    .expect("open session");

    assert!(session_id.starts_with("provider-session-"));
    assert!(!session_id.contains("secret"));
    assert_eq!(state.sessions.lock().await.len(), 1);

    close_provider_gateway_session(session_id.clone(), &state)
        .await
        .expect("close session");
    assert!(state.sessions.lock().await.is_empty());
    assert!(
        close_provider_gateway_session("not-a-session".to_string(), &state)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn closing_a_credential_session_cancels_its_active_requests() {
    let state = ProviderGatewayState::default();
    let session_id = open_provider_gateway_session_with_credential(
        OPENAI_ADAPTER_ID.to_string(),
        OPENAI_ORIGIN.to_string(),
        Zeroizing::new("secret".to_string()),
        &state,
    )
    .await
    .expect("open session");
    let (_session, receiver) =
        admit_provider_gateway_request(&state, "active-request", &session_id)
            .await
            .expect("admit request");

    close_provider_gateway_session(session_id, &state)
        .await
        .expect("close session");

    assert!(*receiver.borrow());
}

#[tokio::test]
async fn credential_sessions_enforce_compiled_adapter_policy() {
    let state = ProviderGatewayState::default();
    assert!(open_provider_gateway_session_with_credential(
        ANTHROPIC_ADAPTER_ID.to_string(),
        ANTHROPIC_ORIGIN.to_string(),
        Zeroizing::new("secret".to_string()),
        &state,
    )
    .await
    .is_ok());
    assert!(open_provider_gateway_session_with_credential(
        ANTHROPIC_ADAPTER_ID.to_string(),
        "https://proxy.example.com".to_string(),
        Zeroizing::new("secret".to_string()),
        &state,
    )
    .await
    .is_err());
    assert!(open_provider_gateway_session_with_credential(
        ANTHROPIC_ADAPTER_ID.to_string(),
        ANTHROPIC_ORIGIN.to_string(),
        Zeroizing::new(String::new()),
        &state,
    )
    .await
    .is_err());
}

#[tokio::test]
async fn credential_sessions_reject_unbounded_growth() {
    let state = ProviderGatewayState::default();
    for _ in 0..MAX_CREDENTIAL_SESSIONS {
        open_provider_gateway_session_with_credential(
            OPENAI_ADAPTER_ID.to_string(),
            OPENAI_ORIGIN.to_string(),
            Zeroizing::new("secret".to_string()),
            &state,
        )
        .await
        .expect("session within bound");
    }

    assert!(open_provider_gateway_session_with_credential(
        OPENAI_ADAPTER_ID.to_string(),
        OPENAI_ORIGIN.to_string(),
        Zeroizing::new("secret".to_string()),
        &state,
    )
    .await
    .is_err());
}

#[tokio::test]
async fn session_opening_rejects_blank_credentials_for_every_provider_session() {
    let state = ProviderGatewayState::default();

    assert!(open_provider_gateway_session(
        ANTHROPIC_ADAPTER_ID.to_string(),
        ANTHROPIC_ORIGIN.to_string(),
        "anthropic".to_string(),
        Zeroizing::new(String::new()),
        &state,
    )
    .await
    .is_err());
    assert!(open_provider_gateway_session(
        OPENAI_RESPONSES_ADAPTER_ID.to_string(),
        OPENAI_ORIGIN.to_string(),
        "openai".to_string(),
        Zeroizing::new(String::new()),
        &state,
    )
    .await
    .is_err());
    assert_eq!(
        open_provider_gateway_session(
            OPENAI_ADAPTER_ID.to_string(),
            "https://provider.example".to_string(),
            "openai-compatible".to_string(),
            Zeroizing::new(String::new()),
            &state,
        )
        .await
        .expect_err("public compatible sessions require a credential"),
        "Provider gateway credential is invalid"
    );
}

#[tokio::test]
async fn session_opening_limits_credential_utf8_bytes() {
    let state = ProviderGatewayState::default();
    let exact_limit = Zeroizing::new("é".repeat(MAX_API_KEY_BYTES / 2));
    assert!(open_provider_gateway_session(
        OPENAI_RESPONSES_ADAPTER_ID.to_string(),
        OPENAI_ORIGIN.to_string(),
        "openai".to_string(),
        exact_limit,
        &state,
    )
    .await
    .is_ok());

    let oversized = Zeroizing::new("é".repeat((MAX_API_KEY_BYTES / 2) + 1));
    assert_eq!(
        open_provider_gateway_session(
            OPENAI_RESPONSES_ADAPTER_ID.to_string(),
            OPENAI_ORIGIN.to_string(),
            "openai".to_string(),
            oversized,
            &state,
        )
        .await
        .expect_err("credential over the byte limit must be rejected"),
        "Provider gateway credential exceeds its size limit"
    );
}
