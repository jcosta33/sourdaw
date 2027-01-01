use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use serde::{Deserialize, Serialize};

mod advertisement;
mod error;

pub use error::DiscoveryError;

use advertisement::{
    retire, Advertisement, DiscoveryDaemon, PROPERTY_APPROVAL_REQUIRED, PROPERTY_HOST_NAME,
    PROPERTY_PROJECT_NAME, PROPERTY_SESSION_ID, SERVICE_TYPE,
};

/// A discovered nearby session advertised via mDNS.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NearbySession {
    pub instance_name: String,
    pub host_name: String,
    pub session_id: String,
    pub project_name: String,
    pub approval_required: bool,
    pub addresses: Vec<String>,
    pub port: u16,
}

/// Manages mDNS service advertisement and discovery for LAN collaboration.
pub struct LanDiscovery {
    daemon: ServiceDaemon,
    advertisement: Advertisement,
    browsing: bool,
    discovered: Arc<Mutex<HashMap<String, NearbySession>>>,
}

impl LanDiscovery {
    pub fn new() -> Result<Self, DiscoveryError> {
        let daemon = ServiceDaemon::new().map_err(DiscoveryError::Start)?;
        Ok(Self {
            daemon,
            advertisement: Advertisement::default(),
            browsing: false,
            discovered: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// Advertise a collaboration session on the local network.
    pub fn advertise(
        &mut self,
        session_id: &str,
        host_name: &str,
        project_name: &str,
        port: u16,
        approval_required: bool,
    ) -> Result<(), DiscoveryError> {
        let instance_name = format!("{} — {}", host_name, project_name);

        let mut properties = HashMap::new();
        properties.insert(PROPERTY_SESSION_ID.to_string(), session_id.to_string());
        properties.insert(PROPERTY_HOST_NAME.to_string(), host_name.to_string());
        properties.insert(PROPERTY_PROJECT_NAME.to_string(), project_name.to_string());
        properties.insert(
            PROPERTY_APPROVAL_REQUIRED.to_string(),
            approval_required.to_string(),
        );

        let service = ServiceInfo::new(
            SERVICE_TYPE,
            &instance_name,
            &format!(
                "{}.local.",
                hostname::get().unwrap_or_default().to_string_lossy()
            ),
            "",
            port,
            properties,
        )
        .map_err(DiscoveryError::CreateServiceInfo)?;

        self.advertisement.register(&self.daemon, service)
    }

    /// Stop advertising the current session.
    pub fn stop_advertising(&mut self) -> Result<(), DiscoveryError> {
        self.advertisement.stop(&self.daemon)
    }

    /// Start browsing for nearby sessions. Discovered sessions are stored internally.
    pub fn start_browsing(&mut self) -> Result<(), DiscoveryError> {
        if self.browsing {
            return Ok(());
        }

        let receiver = self
            .daemon
            .browse(SERVICE_TYPE)
            .map_err(DiscoveryError::Browse)?;

        let discovered = self.discovered.clone();

        self.browsing = true;

        std::thread::spawn(move || {
            while let Ok(event) = receiver.recv() {
                match event {
                    ServiceEvent::ServiceResolved(info) => {
                        let session = NearbySession {
                            instance_name: info.get_fullname().to_string(),
                            host_name: info
                                .get_property_val_str(PROPERTY_HOST_NAME)
                                .unwrap_or("Unknown")
                                .to_string(),
                            session_id: info
                                .get_property_val_str(PROPERTY_SESSION_ID)
                                .unwrap_or("")
                                .to_string(),
                            project_name: info
                                .get_property_val_str(PROPERTY_PROJECT_NAME)
                                .unwrap_or("Untitled")
                                .to_string(),
                            approval_required: info
                                .get_property_val_str(PROPERTY_APPROVAL_REQUIRED)
                                .unwrap_or("false")
                                == "true",
                            addresses: info.get_addresses().iter().map(|a| a.to_string()).collect(),
                            port: info.get_port(),
                        };
                        if let Ok(mut map) = discovered.lock() {
                            map.insert(session.instance_name.clone(), session);
                        }
                    }
                    ServiceEvent::ServiceRemoved(_, fullname) => {
                        if let Ok(mut map) = discovered.lock() {
                            map.remove(&fullname);
                        }
                    }
                    ServiceEvent::SearchStopped(_) => {
                        break;
                    }
                    _ => {}
                }
            }
        });

        Ok(())
    }

    /// Stop browsing for nearby sessions and clear stale discovery results.
    pub fn stop_browsing(&mut self) -> Result<(), DiscoveryError> {
        if !self.browsing {
            return Ok(());
        }

        DiscoveryDaemon::stop_browsing(&self.daemon)?;

        self.browsing = false;
        if let Ok(mut map) = self.discovered.lock() {
            map.clear();
        }

        Ok(())
    }

    /// Get all currently discovered nearby sessions.
    pub fn get_nearby_sessions(&self) -> Vec<NearbySession> {
        self.discovered
            .lock()
            .map(|map| map.values().cloned().collect())
            .unwrap_or_default()
    }

    /// Shut down the mDNS daemon.
    ///
    /// Retires the advertisement before the daemon goes away: dropping the
    /// daemon without unregistering leaves peers seeing a joinable session that
    /// nothing is listening for until the record's TTL expires. A step that
    /// fails does not cancel the ones after it — see [`retire`].
    pub fn shutdown(mut self) -> Result<(), DiscoveryError> {
        let outcome = retire(&self.daemon, &mut self.advertisement, self.browsing);

        // The daemon is gone either way, so the `Drop` backstop must not chase
        // it with an unregister or a browse stop it can no longer deliver.
        self.advertisement.forget();
        self.browsing = false;
        if let Ok(mut map) = self.discovered.lock() {
            map.clear();
        }

        outcome
    }
}

impl Drop for LanDiscovery {
    /// Last-resort retirement for the paths that never reach `shutdown`.
    ///
    /// Best effort and panic-free by construction: a `Drop` that unwinds while
    /// another unwind is in flight aborts the process, and by this point there
    /// is no caller left to hand an error to. `shutdown` clears both pieces of
    /// state, so this is a no-op after an orderly quit.
    fn drop(&mut self) {
        let _ = self.stop_advertising();
        let _ = self.stop_browsing();
    }
}
