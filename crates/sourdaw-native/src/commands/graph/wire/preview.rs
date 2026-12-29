use serde::Deserialize;
use sha2::{Digest, Sha256};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrandBoulePreviewAddress {
    pub(in crate::commands::graph) track_id: String,
    pub(in crate::commands::graph) device_id: String,
    pub(in crate::commands::graph) generation: String,
}

pub(in crate::commands::graph) fn grand_boule_preview_generation(
    incarnation: &str,
    effect_id: usize,
) -> String {
    let mut hash = Sha256::new();
    hash.update(incarnation.as_bytes());
    hash.update(effect_id.to_le_bytes());
    hash.finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
