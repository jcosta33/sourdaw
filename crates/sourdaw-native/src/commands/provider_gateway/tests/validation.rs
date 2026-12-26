use super::super::errors::*;
use super::super::protocol::*;
use super::super::sessions::ProviderCredentialSession;
use super::super::validation::*;
use super::support::*;
use std::net::SocketAddr;
use zeroize::Zeroizing;

#[test]
fn provider_gateway_accepts_only_canonical_https_origins() {
    assert!(parse_canonical_origin("https://api.example.com:8443").is_ok());
    for rejected in [
        "http://api.example.com",
        "https://api.example.com/v1",
        "https://user@api.example.com",
        "https://api.example.com?next=https://evil.example",
    ] {
        assert!(
            parse_canonical_origin(rejected).is_err(),
            "accepted {rejected}"
        );
    }
}

#[test]
fn provider_gateway_rejects_private_metadata_and_mixed_resolution() {
    let public: SocketAddr = "8.8.8.8:443".parse().expect("public fixture");
    let private: SocketAddr = "10.0.0.2:443".parse().expect("private fixture");
    let metadata: SocketAddr = "169.254.169.254:443".parse().expect("metadata fixture");
    assert!(validate_resolved_addresses(&[public]).is_ok());
    assert!(validate_resolved_addresses(&[private]).is_err());
    assert!(validate_resolved_addresses(&[metadata]).is_err());
    assert!(validate_resolved_addresses(&[public, private]).is_err());
    for rejected in ["192.88.99.2:443", "198.51.100.1:443", "203.0.113.1:443"] {
        let address: SocketAddr = rejected.parse().expect("IANA IPv4 fixture");
        assert!(validate_resolved_addresses(&[address]).is_err());
    }
}

#[test]
fn provider_gateway_rejects_iana_non_global_ipv6_ranges() {
    for rejected in [
        "[64:ff9b:1::1]:443",
        "[100::1]:443",
        "[2001:db8::1]:443",
        "[2002:a00:1::1]:443",
        "[3fff::1]:443",
        "[5f00::1]:443",
    ] {
        let address: SocketAddr = rejected.parse().expect("IPv6 fixture");
        assert!(
            validate_resolved_addresses(&[address]).is_err(),
            "accepted {rejected}"
        );
    }
    let public: SocketAddr = "[2606:4700:4700::1111]:443"
        .parse()
        .expect("public IPv6 fixture");
    assert!(validate_resolved_addresses(&[public]).is_ok());
}

#[test]
fn provider_gateway_resolves_anthropic_probe_and_rejects_unknown_operations() {
    let (method, path) = resolve_provider_gateway_operation(ANTHROPIC_ADAPTER_ID, "probe")
        .expect("anthropic probe must resolve");
    assert_eq!(method, reqwest::Method::GET);
    assert_eq!(path, "/v1/models");

    let (method, path) = resolve_provider_gateway_operation(ANTHROPIC_ADAPTER_ID, "request")
        .expect("anthropic request must still resolve");
    assert_eq!(method, reqwest::Method::POST);
    assert_eq!(path, "/v1/messages");

    let (method, path) = resolve_provider_gateway_operation(OPENAI_ADAPTER_ID, "probe")
        .expect("openai probe must still resolve");
    assert_eq!(method, reqwest::Method::GET);
    assert_eq!(path, "/v1/models");

    let unsupported = resolve_provider_gateway_operation(ANTHROPIC_ADAPTER_ID, "unknown")
        .expect_err("unsupported operations must fail");
    assert_eq!(unsupported, ProviderGatewayError::UnsupportedOperation);
    assert_eq!(
        unsupported.to_string(),
        "Provider gateway operation is not supported by the compiled adapter"
    );
    assert!(resolve_provider_gateway_operation(OPENAI_ADAPTER_ID, "delete").is_err());
}

#[test]
fn provider_gateway_resolves_openai_responses_paths() {
    let (method, path) = resolve_provider_gateway_operation(OPENAI_RESPONSES_ADAPTER_ID, "probe")
        .expect("openai responses probe must resolve");
    assert_eq!(method, reqwest::Method::GET);
    assert_eq!(path, "/v1/models");

    let (method, path) = resolve_provider_gateway_operation(OPENAI_RESPONSES_ADAPTER_ID, "request")
        .expect("openai responses request must resolve");
    assert_eq!(method, reqwest::Method::POST);
    assert_eq!(path, "/v1/responses");

    assert!(resolve_provider_gateway_operation(OPENAI_RESPONSES_ADAPTER_ID, "delete").is_err());
}

#[test]
fn first_party_credentials_are_bound_to_first_party_origins() {
    assert!(
        validate_credential_binding(OPENAI_RESPONSES_ADAPTER_ID, OPENAI_ORIGIN, "openai").is_ok()
    );
    assert!(validate_credential_binding(OPENAI_ADAPTER_ID, OPENAI_ORIGIN, "openai").is_err());
    assert!(validate_credential_binding(
        OPENAI_RESPONSES_ADAPTER_ID,
        "https://provider.example",
        "openai-compatible"
    )
    .is_err());
    let third_party = validate_adapter(OPENAI_RESPONSES_ADAPTER_ID, "https://provider.example")
        .expect_err("the responses adapter must refuse a third-party origin");
    assert_eq!(third_party, ProviderGatewayError::OpenAiOriginRequired);
    assert_eq!(
        third_party.to_string(),
        "OpenAI requires its compiled origin"
    );
    assert!(validate_adapter(OPENAI_RESPONSES_ADAPTER_ID, OPENAI_ORIGIN).is_ok());
    assert!(
        validate_credential_binding(ANTHROPIC_ADAPTER_ID, ANTHROPIC_ORIGIN, "anthropic").is_ok()
    );
    assert!(validate_credential_binding(
        OPENAI_ADAPTER_ID,
        "https://provider.example",
        "openai-compatible"
    )
    .is_ok());
    assert!(
        validate_credential_binding(OPENAI_ADAPTER_ID, "https://provider.example", "openai")
            .is_err()
    );
    assert!(validate_credential_binding(
        ANTHROPIC_ADAPTER_ID,
        ANTHROPIC_ORIGIN,
        "openai-compatible"
    )
    .is_err());
    assert!(
        validate_credential_binding(OPENAI_ADAPTER_ID, OPENAI_ORIGIN, "openai-compatible").is_err()
    );
}

#[test]
fn provider_gateway_refuses_cross_origin_request_urls() {
    let (origin_url, _host, _port) =
        parse_canonical_origin(ANTHROPIC_ORIGIN).expect("anthropic origin");

    assert_eq!(
        compile_request_url(&origin_url, "/v1/messages")
            .expect("a same-origin path must compile")
            .as_str(),
        "https://api.anthropic.com/v1/messages"
    );

    for crossed in [
        "//evil.example/v1/messages",
        "https://evil.example/v1/messages",
    ] {
        let refusal = compile_request_url(&origin_url, crossed)
            .expect_err("a cross-origin path must be refused");
        assert_eq!(
            refusal,
            ProviderGatewayError::CrossOriginRequest,
            "accepted {crossed}"
        );
        assert_eq!(
            refusal.to_string(),
            "Provider gateway refused to forward a request across origins",
            "accepted {crossed}"
        );
    }
}

#[test]
fn provider_gateway_webview_boundary_rejects_oversize_bodies_and_credentials() {
    assert!(validate_request_body(None).is_ok());
    assert!(validate_request_body(Some(&"a".repeat(MAX_REQUEST_BODY_BYTES))).is_ok());
    let oversize_body = validate_request_body(Some(&"a".repeat(MAX_REQUEST_BODY_BYTES + 1)))
        .expect_err("a body one byte over the limit must be refused");
    assert_eq!(oversize_body, ProviderGatewayError::RequestBodyTooLarge);
    assert_eq!(
        oversize_body.to_string(),
        "Provider gateway request exceeds its body limit"
    );

    assert!(validate_credential("openai", &Zeroizing::new("a".repeat(MAX_API_KEY_BYTES))).is_ok());
    let oversize_credential =
        validate_credential("openai", &Zeroizing::new("a".repeat(MAX_API_KEY_BYTES + 1)))
            .expect_err("a credential over the limit must be refused");
    assert_eq!(
        oversize_credential,
        ProviderGatewayError::CredentialTooLarge
    );
    assert_eq!(
        oversize_credential.to_string(),
        "Provider gateway credential exceeds its size limit"
    );

    let session = ProviderCredentialSession {
        adapter_id: OPENAI_ADAPTER_ID.to_string(),
        origin: OPENAI_ORIGIN.to_string(),
        api_key: Zeroizing::new("sk-fixture".to_string()),
    };
    assert_eq!(
        credential_type_is_zeroizing(&session).as_str(),
        "sk-fixture"
    );
}
