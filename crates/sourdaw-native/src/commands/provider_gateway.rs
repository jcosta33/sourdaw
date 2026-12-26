//! The provider gateway: credential sessions and the validated HTTPS transport.

mod errors;
mod protocol;
mod sessions;
mod transport;
mod validation;

pub use self::errors::ProviderGatewayError;
pub use self::protocol::ProviderGatewayEvent;
pub use self::sessions::{
    close_provider_gateway_session, open_provider_gateway_session, ProviderGatewayState,
};
pub use self::transport::{cancel_provider_gateway_request, provider_gateway_request};

#[cfg(test)]
mod tests;
