use super::super::errors::*;

#[test]
fn provider_gateway_errors_print_the_text_the_renderer_receives() {
    for (error, text) in [
        (
            ProviderGatewayError::InvalidRequestId,
            "Provider gateway request ID is invalid",
        ),
        (
            ProviderGatewayError::InvalidSessionId,
            "Provider gateway session ID is invalid",
        ),
        (
            ProviderGatewayError::OpenAiOriginRequired,
            "OpenAI requires its compiled origin",
        ),
        (
            ProviderGatewayError::AnthropicOriginRequired,
            "Anthropic requires its compiled origin",
        ),
        (
            ProviderGatewayError::AdapterNotCompiled,
            "Provider gateway adapter is not compiled into this release",
        ),
        (
            ProviderGatewayError::InvalidCredentialSource,
            "Provider gateway credential source is invalid",
        ),
        (
            ProviderGatewayError::CredentialTooLarge,
            "Provider gateway credential exceeds its size limit",
        ),
        (
            ProviderGatewayError::InvalidCredential,
            "Provider gateway credential is invalid",
        ),
        (
            ProviderGatewayError::CredentialBindingMismatch,
            "Provider gateway credential source does not match its adapter and origin",
        ),
        (
            ProviderGatewayError::DnsReturnedNoAddresses,
            "Provider gateway DNS lookup returned no addresses",
        ),
        (
            ProviderGatewayError::NonGlobalResolution,
            "Provider gateway rejected a non-global or mixed DNS resolution",
        ),
        (
            ProviderGatewayError::InvalidOrigin,
            "Provider gateway origin is invalid",
        ),
        (
            ProviderGatewayError::NonCanonicalOrigin,
            "Provider gateway requires a canonical HTTPS host-and-port origin",
        ),
        (
            ProviderGatewayError::OriginMissingHost,
            "Provider gateway origin is missing a host",
        ),
        (
            ProviderGatewayError::OriginMissingPort,
            "Provider gateway origin is missing a port",
        ),
        (
            ProviderGatewayError::RequestBodyTooLarge,
            "Provider gateway request exceeds its body limit",
        ),
        (
            ProviderGatewayError::RequestUrlUncompilable,
            "Provider gateway could not compile the request URL",
        ),
        (
            ProviderGatewayError::CrossOriginRequest,
            "Provider gateway refused to forward a request across origins",
        ),
        (
            ProviderGatewayError::TransportUnavailable,
            "Provider gateway transport could not be initialized",
        ),
        (
            ProviderGatewayError::RequestIdActive,
            "Provider gateway request ID is already active",
        ),
        (
            ProviderGatewayError::TooManyCancellations,
            "Provider gateway has too many pending cancellation records",
        ),
        (
            ProviderGatewayError::SessionUnavailable,
            "Provider gateway credential session is unavailable",
        ),
        (
            ProviderGatewayError::Cancelled,
            "Provider gateway request was cancelled",
        ),
        (
            ProviderGatewayError::TooManySessions,
            "Provider gateway has too many credential sessions",
        ),
        (
            ProviderGatewayError::UnsupportedOperation,
            "Provider gateway operation is not supported by the compiled adapter",
        ),
        (
            ProviderGatewayError::DnsLookupFailed,
            "Provider gateway DNS lookup failed",
        ),
        (
            ProviderGatewayError::RequestFailed,
            "Provider gateway request failed",
        ),
        (
            ProviderGatewayError::ResponseChannelClosed,
            "Provider gateway response channel closed",
        ),
        (
            ProviderGatewayError::ResponseStreamFailed,
            "Provider gateway response stream failed",
        ),
        (
            ProviderGatewayError::ResponseTooLarge,
            "Provider gateway response exceeded its size limit",
        ),
        (
            ProviderGatewayError::TooManyResponseEvents,
            "Provider gateway response exceeded its event limit",
        ),
    ] {
        assert_eq!(error.to_string(), text);
    }
}
