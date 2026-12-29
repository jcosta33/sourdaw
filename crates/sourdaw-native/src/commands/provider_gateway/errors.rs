/// Why the provider gateway refused or abandoned a request.
///
/// No variant carries a value: the gateway never echoes an origin, a request
/// body or a credential back into its error text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderGatewayError {
    InvalidRequestId,
    InvalidSessionId,
    OpenAiOriginRequired,
    AnthropicOriginRequired,
    AdapterNotCompiled,
    InvalidCredentialSource,
    CredentialTooLarge,
    InvalidCredential,
    CredentialBindingMismatch,
    DnsReturnedNoAddresses,
    NonGlobalResolution,
    InvalidOrigin,
    NonCanonicalOrigin,
    OriginMissingHost,
    OriginMissingPort,
    RequestBodyTooLarge,
    RequestUrlUncompilable,
    CrossOriginRequest,
    TransportUnavailable,
    RequestIdActive,
    TooManyCancellations,
    SessionUnavailable,
    Cancelled,
    TooManySessions,
    UnsupportedOperation,
    DnsLookupFailed,
    RequestFailed,
    ResponseChannelClosed,
    ResponseStreamFailed,
    ResponseTooLarge,
    TooManyResponseEvents,
}

impl std::fmt::Display for ProviderGatewayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidRequestId => "Provider gateway request ID is invalid",
            Self::InvalidSessionId => "Provider gateway session ID is invalid",
            Self::OpenAiOriginRequired => "OpenAI requires its compiled origin",
            Self::AnthropicOriginRequired => "Anthropic requires its compiled origin",
            Self::AdapterNotCompiled => {
                "Provider gateway adapter is not compiled into this release"
            }
            Self::InvalidCredentialSource => "Provider gateway credential source is invalid",
            Self::CredentialTooLarge => "Provider gateway credential exceeds its size limit",
            Self::InvalidCredential => "Provider gateway credential is invalid",
            Self::CredentialBindingMismatch => {
                "Provider gateway credential source does not match its adapter and origin"
            }
            Self::DnsReturnedNoAddresses => "Provider gateway DNS lookup returned no addresses",
            Self::NonGlobalResolution => {
                "Provider gateway rejected a non-global or mixed DNS resolution"
            }
            Self::InvalidOrigin => "Provider gateway origin is invalid",
            Self::NonCanonicalOrigin => {
                "Provider gateway requires a canonical HTTPS host-and-port origin"
            }
            Self::OriginMissingHost => "Provider gateway origin is missing a host",
            Self::OriginMissingPort => "Provider gateway origin is missing a port",
            Self::RequestBodyTooLarge => "Provider gateway request exceeds its body limit",
            Self::RequestUrlUncompilable => "Provider gateway could not compile the request URL",
            Self::CrossOriginRequest => {
                "Provider gateway refused to forward a request across origins"
            }
            Self::TransportUnavailable => "Provider gateway transport could not be initialized",
            Self::RequestIdActive => "Provider gateway request ID is already active",
            Self::TooManyCancellations => {
                "Provider gateway has too many pending cancellation records"
            }
            Self::SessionUnavailable => "Provider gateway credential session is unavailable",
            Self::Cancelled => "Provider gateway request was cancelled",
            Self::TooManySessions => "Provider gateway has too many credential sessions",
            Self::UnsupportedOperation => {
                "Provider gateway operation is not supported by the compiled adapter"
            }
            Self::DnsLookupFailed => "Provider gateway DNS lookup failed",
            Self::RequestFailed => "Provider gateway request failed",
            Self::ResponseChannelClosed => "Provider gateway response channel closed",
            Self::ResponseStreamFailed => "Provider gateway response stream failed",
            Self::ResponseTooLarge => "Provider gateway response exceeded its size limit",
            Self::TooManyResponseEvents => "Provider gateway response exceeded its event limit",
        })
    }
}

impl std::error::Error for ProviderGatewayError {}
