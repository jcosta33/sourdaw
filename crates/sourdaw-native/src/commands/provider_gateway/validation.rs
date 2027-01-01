use super::errors::ProviderGatewayError;
use super::protocol::{
    ANTHROPIC_ADAPTER_ID, ANTHROPIC_ORIGIN, MAX_API_KEY_BYTES, MAX_REQUEST_BODY_BYTES,
    OPENAI_ADAPTER_ID, OPENAI_ORIGIN, OPENAI_RESPONSES_ADAPTER_ID,
};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use zeroize::Zeroizing;

pub(crate) fn validate_request_id(request_id: &str) -> Result<(), ProviderGatewayError> {
    if request_id.is_empty()
        || request_id.len() > 128
        || !request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err(ProviderGatewayError::InvalidRequestId);
    }
    Ok(())
}

pub(crate) fn validate_session_id(session_id: &str) -> Result<(), ProviderGatewayError> {
    let Some(suffix) = session_id.strip_prefix("provider-session-") else {
        return Err(ProviderGatewayError::InvalidSessionId);
    };
    if suffix.len() != 32 || !suffix.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ProviderGatewayError::InvalidSessionId);
    }
    Ok(())
}

pub(crate) fn validate_adapter(adapter_id: &str, origin: &str) -> Result<(), ProviderGatewayError> {
    match adapter_id {
        OPENAI_ADAPTER_ID => {
            parse_canonical_origin(origin)?;
        }
        OPENAI_RESPONSES_ADAPTER_ID => {
            if origin != OPENAI_ORIGIN {
                return Err(ProviderGatewayError::OpenAiOriginRequired);
            }
        }
        ANTHROPIC_ADAPTER_ID => {
            if origin != ANTHROPIC_ORIGIN {
                return Err(ProviderGatewayError::AnthropicOriginRequired);
            }
        }
        _ => return Err(ProviderGatewayError::AdapterNotCompiled),
    }
    Ok(())
}

pub(crate) fn validate_credential(
    source: &str,
    credential: &Zeroizing<String>,
) -> Result<(), ProviderGatewayError> {
    match source {
        "anthropic" | "openai" | "openai-compatible" => (),
        _ => return Err(ProviderGatewayError::InvalidCredentialSource),
    }
    if credential.len() > MAX_API_KEY_BYTES {
        return Err(ProviderGatewayError::CredentialTooLarge);
    }
    if credential.is_empty() {
        return Err(ProviderGatewayError::InvalidCredential);
    }
    Ok(())
}

pub(crate) fn validate_credential_binding(
    adapter_id: &str,
    origin: &str,
    source: &str,
) -> Result<(), ProviderGatewayError> {
    let valid = match source {
        "anthropic" => adapter_id == ANTHROPIC_ADAPTER_ID && origin == ANTHROPIC_ORIGIN,
        "openai" => adapter_id == OPENAI_RESPONSES_ADAPTER_ID && origin == OPENAI_ORIGIN,
        "openai-compatible" => adapter_id == OPENAI_ADAPTER_ID && origin != OPENAI_ORIGIN,
        _ => false,
    };
    if !valid {
        return Err(ProviderGatewayError::CredentialBindingMismatch);
    }
    Ok(())
}

pub(crate) fn ipv4_is_public_global(address: Ipv4Addr) -> bool {
    let [a, b, c, _d] = address.octets();
    !(a == 0
        || a == 10
        || a == 127
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 0)
        || (a == 192 && b == 168)
        || (a == 192 && b == 88 && c == 99)
        || (a == 192 && b == 0 && c == 2)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224)
}

pub(crate) fn ipv6_is_public_global(address: Ipv6Addr) -> bool {
    if let Some(mapped) = address.to_ipv4_mapped() {
        return ipv4_is_public_global(mapped);
    }
    let segments = address.segments();
    let first = segments[0];
    let second = segments[1];
    let is_global_unicast = (0x2000..=0x3fff).contains(&first);
    let is_iana_protocol_assignment = first == 0x2001 && second <= 0x01ff;
    let is_deprecated_6to4 = first == 0x2002;
    let is_documentation =
        (first == 0x2001 && second == 0x0db8) || (first == 0x3fff && (second & 0xf000) == 0);
    is_global_unicast && !is_iana_protocol_assignment && !is_deprecated_6to4 && !is_documentation
}

pub(crate) fn address_is_public_global(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => ipv4_is_public_global(address),
        IpAddr::V6(address) => ipv6_is_public_global(address),
    }
}

pub(crate) fn validate_resolved_addresses(
    addresses: &[SocketAddr],
) -> Result<(), ProviderGatewayError> {
    if addresses.is_empty() {
        return Err(ProviderGatewayError::DnsReturnedNoAddresses);
    }
    if addresses
        .iter()
        .any(|address| !address_is_public_global(address.ip()))
    {
        #[cfg(test)]
        if addresses.iter().all(|address| address.ip().is_loopback()) {
            return Ok(());
        }
        return Err(ProviderGatewayError::NonGlobalResolution);
    }
    Ok(())
}

pub(crate) fn parse_canonical_origin(
    origin: &str,
) -> Result<(reqwest::Url, String, u16), ProviderGatewayError> {
    let parsed = reqwest::Url::parse(origin).map_err(|_| ProviderGatewayError::InvalidOrigin)?;
    #[cfg(not(test))]
    let scheme_valid = parsed.scheme() == "https";
    #[cfg(test)]
    let scheme_valid = parsed.scheme() == "https"
        || (parsed.scheme() == "http" && parsed.host_str() == Some("127.0.0.1"));
    if !scheme_valid
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.path() != "/"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || parsed.origin().ascii_serialization() != origin
    {
        return Err(ProviderGatewayError::NonCanonicalOrigin);
    }
    let host = parsed
        .host_str()
        .ok_or(ProviderGatewayError::OriginMissingHost)?
        .to_string();
    let port = parsed
        .port_or_known_default()
        .ok_or(ProviderGatewayError::OriginMissingPort)?;
    Ok((parsed, host, port))
}

pub(crate) fn validate_request_body(body: Option<&str>) -> Result<(), ProviderGatewayError> {
    if body.is_some_and(|value| value.len() > MAX_REQUEST_BODY_BYTES) {
        return Err(ProviderGatewayError::RequestBodyTooLarge);
    }
    Ok(())
}

pub(crate) fn compile_request_url(
    origin_url: &reqwest::Url,
    path: &str,
) -> Result<reqwest::Url, ProviderGatewayError> {
    let request_url = origin_url
        .join(path)
        .map_err(|_| ProviderGatewayError::RequestUrlUncompilable)?;
    if request_url.origin() != origin_url.origin() {
        return Err(ProviderGatewayError::CrossOriginRequest);
    }
    Ok(request_url)
}

pub(crate) fn resolve_provider_gateway_operation(
    adapter_id: &str,
    operation: &str,
) -> Result<(reqwest::Method, &'static str), ProviderGatewayError> {
    match (adapter_id, operation) {
        (OPENAI_ADAPTER_ID, "probe") => Ok((reqwest::Method::GET, "/v1/models")),
        (OPENAI_ADAPTER_ID, "request") => Ok((reqwest::Method::POST, "/v1/chat/completions")),
        (OPENAI_RESPONSES_ADAPTER_ID, "probe") => Ok((reqwest::Method::GET, "/v1/models")),
        (OPENAI_RESPONSES_ADAPTER_ID, "request") => Ok((reqwest::Method::POST, "/v1/responses")),
        (ANTHROPIC_ADAPTER_ID, "probe") => Ok((reqwest::Method::GET, "/v1/models")),
        (ANTHROPIC_ADAPTER_ID, "request") => Ok((reqwest::Method::POST, "/v1/messages")),
        _ => Err(ProviderGatewayError::UnsupportedOperation),
    }
}
