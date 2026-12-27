use std::collections::HashMap;
use std::sync::Arc;

/// One registered piece of timeline material: planar stereo PCM and the rate
/// it was decoded at.
///
/// `right` is empty for mono material, matching `daw_engine::TimelineClip`'s
/// own convention, and `sample_rate` is the *material's* rate — a clip
/// scheduled onto an engine running at a different rate is converted at the
/// clip's `playback_rate` (rate conversion, not time stretch).
///
/// The channels are shared, not owned: one registration allocates the PCM once
/// and every clip scheduled over it holds the same allocation. Material is
/// immutable once registered — re-registering an id replaces the whole sample —
/// so there is nothing for sharing to race against, and the clips a project
/// makes of one take (loop passes, comp regions, gap fills) cost a pointer each
/// instead of a copy each.
#[derive(Clone, Debug)]
pub struct TimelineSample {
    pub left: Arc<[f32]>,
    pub right: Arc<[f32]>,
    pub sample_rate: f32,
}

impl TimelineSample {
    /// Total bytes of decoded planar PCM held in memory for this sample.
    pub fn byte_len(&self) -> usize {
        (self.left.len() + self.right.len()) * std::mem::size_of::<f32>()
    }
}

/// Default byte budget for the native timeline sample pool: 512 MiB.
/// At 48 kHz 32-bit float stereo (~375 KiB/sec), this holds ~23 minutes of decoded PCM.
pub const DEFAULT_TIMELINE_SAMPLE_POOL_BYTES: usize = 512 * 1024 * 1024;

#[derive(Clone, Debug)]
pub(super) struct TimelineSampleEntry {
    sample: TimelineSample,
    touched: u64,
    byte_len: usize,
}

/// Why a legacy timeline registration was not admitted into the sample pool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegacyMaterialRefusal {
    /// The pool is fenced: registration must go through a material lease.
    LeaseRequired,
    /// The pool's byte count would overflow.
    ByteCountOverflow,
    /// The sample exceeds the byte budget or the retirement capacity.
    OverBudget,
}

impl std::fmt::Display for LegacyMaterialRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::LeaseRequired => "Legacy timeline registration requires a material lease",
            Self::ByteCountOverflow => "Timeline byte count overflow",
            Self::OverBudget => {
                "Timeline sample exceeds the native pool budget or retirement capacity"
            }
        })
    }
}

impl std::error::Error for LegacyMaterialRefusal {}

/// A bounded, LRU-evicting pool of decoded timeline PCM material (#2229).
///
/// Decoded timeline material is registered once via `register_timeline_sample` and
/// resolved by `schedule-clip` during graph mapping. To bound native process RSS
/// across repeated project exports and long sessions, registrations exceeding `max_bytes`
/// evict the least-recently-registered sample(s).
#[derive(Clone, Debug)]
pub struct TimelineSamplePool {
    samples: HashMap<String, TimelineSampleEntry>,
    touch_counter: u64,
    total_bytes: usize,
    max_bytes: usize,
    pub(crate) residency: crate::commands::timeline_sample_lifecycle::TimelineMaterialResidency,
}

impl TimelineSamplePool {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            samples: HashMap::new(),
            touch_counter: 0,
            total_bytes: 0,
            max_bytes,
            residency: Default::default(),
        }
    }

    pub fn get(&self, id: &str) -> Option<&TimelineSample> {
        self.samples.get(id).map(|e| &e.sample)
    }

    pub fn contains_key(&self, id: &str) -> bool {
        self.samples.contains_key(id)
    }

    pub fn len(&self) -> usize {
        self.samples.len() + self.residency.resident_len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn total_bytes(&self) -> usize {
        self.total_bytes + self.residency.accounted_bytes()
    }

    pub fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    pub fn set_max_bytes(&mut self, max_bytes: usize) {
        self.max_bytes = max_bytes;
        while self.total_bytes > self.max_bytes && !self.samples.is_empty() {
            let Some(oldest) = self
                .samples
                .iter()
                .min_by_key(|(_, e)| e.touched)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(entry) = self.samples.remove(&oldest) {
                self.residency.remember_retired(None, &entry.sample);
                self.total_bytes = self.total_bytes.saturating_sub(entry.byte_len);
            }
        }
    }

    pub(crate) fn has_legacy_material_readers(&self) -> bool {
        self.samples.values().any(|entry| {
            Arc::strong_count(&entry.sample.left) > 1
                || (!entry.sample.right.is_empty() && Arc::strong_count(&entry.sample.right) > 1)
        }) || self.residency.has_legacy_readers()
    }

    pub(crate) fn admit_legacy_material(
        &self,
        id: &str,
        bytes: usize,
    ) -> Result<(), LegacyMaterialRefusal> {
        if self.residency.fenced() {
            return Err(LegacyMaterialRefusal::LeaseRequired);
        }
        let reclaimable: usize = self
            .samples
            .values()
            .filter(|row| {
                Arc::strong_count(&row.sample.left) == 1
                    && (row.sample.right.is_empty() || Arc::strong_count(&row.sample.right) == 1)
            })
            .map(|row| row.byte_len)
            .sum();
        let minimum = self
            .total_bytes()
            .checked_add(bytes)
            .ok_or(LegacyMaterialRefusal::ByteCountOverflow)?
            .saturating_sub(reclaimable);
        if bytes > self.max_bytes
            || minimum > self.max_bytes
            || !self.residency.can_track_material(
                self.samples.len() + usize::from(!self.samples.contains_key(id)),
            )
        {
            return Err(LegacyMaterialRefusal::OverBudget);
        }
        Ok(())
    }

    pub fn insert(&mut self, id: String, sample: TimelineSample) {
        self.touch_counter += 1;
        let touched = self.touch_counter;
        let byte_len = sample.byte_len();
        if let Some(prev) = self.samples.remove(&id) {
            self.residency.remember_retired(None, &prev.sample);
            self.total_bytes = self.total_bytes.saturating_sub(prev.byte_len);
        }
        self.samples.insert(
            id.clone(),
            TimelineSampleEntry {
                sample,
                touched,
                byte_len,
            },
        );
        self.total_bytes += byte_len;
        while self.total_bytes() > self.max_bytes && self.samples.len() > 1 {
            let Some(oldest) = self
                .samples
                .iter()
                .filter(|(k, _)| *k != &id)
                .min_by_key(|(_, e)| e.touched)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(entry) = self.samples.remove(&oldest) {
                self.residency.remember_retired(None, &entry.sample);
                self.total_bytes = self.total_bytes.saturating_sub(entry.byte_len);
            }
        }
    }

    pub fn remove(&mut self, id: &str) -> Option<TimelineSample> {
        let entry = self.samples.remove(id)?;
        self.residency.remember_retired(None, &entry.sample);
        self.total_bytes = self.total_bytes.saturating_sub(entry.byte_len);
        Some(entry.sample)
    }

    pub fn clear(&mut self) {
        for entry in self.samples.values() {
            self.residency.remember_retired(None, &entry.sample);
        }
        self.samples.clear();
        self.total_bytes = 0;
    }
}

impl Default for TimelineSamplePool {
    fn default() -> Self {
        Self::new(DEFAULT_TIMELINE_SAMPLE_POOL_BYTES)
    }
}
