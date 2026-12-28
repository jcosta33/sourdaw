use crate::state::AppState;
use daw_plugin_host::PluginParameterEventQueue;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::sync::RwLockReadGuard;
use uuid::{Uuid, Variant};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostedPluginDocument {
    pub window_id: String,
    pub document_id: String,
}

impl HostedPluginDocument {
    pub fn is_current(&self, state: &AppState) -> bool {
        self.guard_current(state).is_some()
    }

    pub fn guard_current<'state>(
        &self,
        state: &'state AppState,
    ) -> Option<RwLockReadGuard<'state, Option<Self>>> {
        let current = state.hosted_plugin_document.read().ok()?;
        (current.as_ref() == Some(self)).then_some(current)
    }
}

/// Identity input from the committed project device. It grants no authority
/// until it matches the retained runtime's native receipt and vetted class.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostedReloadRequest {
    pub project_id: String,
    pub device_id: String,
    pub saved_state_sha256: Option<String>,
}

impl HostedReloadRequest {
    pub fn project_id(&self) -> Option<Uuid> {
        let id = Uuid::parse_str(&self.project_id).ok()?;
        (id.hyphenated()
            .to_string()
            .eq_ignore_ascii_case(&self.project_id)
            && id.get_variant() == Variant::RFC4122
            && (1..=8).contains(&id.get_version_num()))
        .then_some(id)
    }
}

pub(crate) struct HostedReloadIdentity {
    pub project_id: Uuid,
    pub device_id: String,
    pub plugin_id: String,
    pub accepted_state_sha256: Option<String>,
}

#[derive(Clone)]
pub(crate) struct HostedVst3Stream {
    pub id: String,
    pub floor: usize,
    pub queue: Arc<PluginParameterEventQueue>,
}

impl HostedVst3Stream {
    pub fn new(queue: Arc<PluginParameterEventQueue>) -> Option<Self> {
        let floor = queue.vst3_owner_floor()?;
        Some(Self {
            id: Uuid::new_v4().to_string(),
            floor,
            queue,
        })
    }
}

pub(crate) struct HostedReloadReceipt {
    pub owner: HostedPluginDocument,
    pub adoption: Option<HostedReloadIdentity>,
    pub is_vst3: bool,
    pub vst3_stream: Option<HostedVst3Stream>,
}

pub(crate) fn state_digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
