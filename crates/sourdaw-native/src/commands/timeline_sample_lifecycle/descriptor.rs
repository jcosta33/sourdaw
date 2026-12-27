use super::errors::TimelineMaterialError;
use serde::Deserialize;
use serde_json::{json, Value};

pub(crate) const MAX_OWNERS: usize = 64;
pub(crate) const MAX_LEASES: usize = 256;
pub(crate) const MAX_MATERIALS: usize = 8192;
pub(crate) const MAX_ID_BYTES: usize = 256;
pub(crate) const MAX_FRAMES: usize = 48_000 * 600;

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MaterialDescriptor {
    pub(crate) source_id: String,
    pub(crate) version: String,
    pub(crate) frames: usize,
    pub(crate) channels: usize,
    pub(crate) sample_rate: f64,
}

impl MaterialDescriptor {
    pub(crate) fn bytes(&self) -> Result<usize, TimelineMaterialError> {
        if self.source_id.is_empty()
            || self.source_id.len() > MAX_ID_BYTES
            || self.version.is_empty()
            || self.version.len() > MAX_ID_BYTES
            || self.frames == 0
            || self.frames > MAX_FRAMES
            || !matches!(self.channels, 1 | 2)
            || !self.sample_rate.is_finite()
            || self.sample_rate <= 0.0
            || self.sample_rate > f64::from(f32::MAX)
        {
            return Err(TimelineMaterialError::InvalidDescriptor);
        }
        self.frames
            .checked_mul(self.channels)
            .and_then(|n| n.checked_mul(4))
            .ok_or(TimelineMaterialError::MaterialByteCountOverflow)
    }

    pub(crate) fn wire(&self) -> Value {
        json!({"sourceId": self.source_id, "version": self.version,
            "frames": self.frames, "channels": self.channels, "sampleRate": self.sample_rate})
    }
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub(crate) struct MaterialKey {
    pub(crate) owner: String,
    pub(crate) source_id: String,
    pub(crate) version: String,
}
