/// Why an mDNS discovery operation failed.
///
/// `Display` is the message the renderer receives through the LAN discovery
/// commands, so rewording a variant changes what TypeScript sees.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiscoveryError {
    /// The mDNS daemon could not start.
    Start(mdns_sd::Error),
    /// The advertised service description is malformed.
    CreateServiceInfo(mdns_sd::Error),
    /// The daemon refused to register the service.
    Register(mdns_sd::Error),
    /// The daemon refused to unregister the service.
    Unregister(mdns_sd::Error),
    /// The daemon refused to start browsing.
    Browse(mdns_sd::Error),
    /// The daemon refused to stop browsing.
    StopBrowsing(mdns_sd::Error),
    /// The daemon refused to shut down.
    Shutdown(mdns_sd::Error),
}

impl std::fmt::Display for DiscoveryError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Start(error) => write!(formatter, "Failed to start mDNS: {error}"),
            Self::CreateServiceInfo(error) => {
                write!(formatter, "Failed to create service info: {error}")
            }
            Self::Register(error) => write!(formatter, "Failed to register mDNS service: {error}"),
            Self::Unregister(error) => {
                write!(formatter, "Failed to unregister mDNS service: {error}")
            }
            Self::Browse(error) => write!(formatter, "Failed to browse mDNS: {error}"),
            Self::StopBrowsing(error) => write!(formatter, "Failed to stop mDNS browsing: {error}"),
            Self::Shutdown(error) => write!(formatter, "Failed to shutdown mDNS: {error}"),
        }
    }
}

impl std::error::Error for DiscoveryError {}

#[cfg(test)]
mod tests {
    use super::DiscoveryError;

    fn daemon_refused() -> mdns_sd::Error {
        mdns_sd::Error::Msg("daemon refused".to_string())
    }

    /// The renderer receives these messages verbatim through the LAN discovery
    /// commands, so each variant's text is pinned byte for byte.
    #[test]
    fn errors_print_the_messages_the_renderer_receives() {
        let cases = [
            (
                DiscoveryError::Start(daemon_refused()),
                "Failed to start mDNS: daemon refused",
            ),
            (
                DiscoveryError::CreateServiceInfo(daemon_refused()),
                "Failed to create service info: daemon refused",
            ),
            (
                DiscoveryError::Register(daemon_refused()),
                "Failed to register mDNS service: daemon refused",
            ),
            (
                DiscoveryError::Unregister(daemon_refused()),
                "Failed to unregister mDNS service: daemon refused",
            ),
            (
                DiscoveryError::Browse(daemon_refused()),
                "Failed to browse mDNS: daemon refused",
            ),
            (
                DiscoveryError::StopBrowsing(daemon_refused()),
                "Failed to stop mDNS browsing: daemon refused",
            ),
            (
                DiscoveryError::Shutdown(daemon_refused()),
                "Failed to shutdown mDNS: daemon refused",
            ),
        ];

        for (error, message) in cases {
            assert_eq!(error.to_string(), message);
        }
    }
}
