use super::descriptor::{MaterialDescriptor, MaterialKey, MAX_LEASES, MAX_MATERIALS};
use super::errors::TimelineMaterialError;
use crate::state::{TimelineSample, TimelineSamplePool};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Weak};

#[derive(Clone, Debug)]
pub(crate) struct MaterialEntry {
    pub(crate) descriptor: MaterialDescriptor,
    // Identity belongs to this immutable entry, independently of its PCM readers.
    pub(crate) identity: Arc<()>,
    pub(crate) sample: Option<TimelineSample>,
    pub(crate) pins: usize,
    pub(crate) touched: u64,
}

#[derive(Clone, Debug)]
pub(crate) struct MaterialLease {
    pub(crate) owner: String,
    pub(crate) keys: Vec<MaterialKey>,
}

#[derive(Clone, Debug)]
pub(crate) struct RetiredMaterial {
    pub(crate) owner: Option<String>,
    pub(crate) left: Weak<[f32]>,
    pub(crate) right: Weak<[f32]>,
    pub(crate) bytes: usize,
}

impl RetiredMaterial {
    pub(crate) fn reading(&self) -> bool {
        self.left.strong_count() > 0 || self.right.strong_count() > 0
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct TimelineMaterialResidency {
    pub(crate) fenced: bool,
    pub(crate) next_token: u64,
    pub(crate) owners: HashSet<String>,
    pub(crate) leases: HashMap<String, MaterialLease>,
    pub(crate) materials: HashMap<MaterialKey, MaterialEntry>,
    pub(crate) retired: Vec<RetiredMaterial>,
    pub(crate) retirement_fences: HashMap<String, (u64, u64)>,
}

impl TimelineMaterialResidency {
    pub(crate) fn resident_len(&self) -> usize {
        self.materials
            .values()
            .filter(|row| row.sample.is_some())
            .count()
    }

    pub(crate) fn has_legacy_readers(&self) -> bool {
        self.retired
            .iter()
            .any(|row| row.owner.is_none() && row.reading())
    }

    pub(crate) fn accounted_bytes(&self) -> usize {
        self.materials
            .values()
            .map(|row| row.descriptor.frames * row.descriptor.channels * 4)
            .sum::<usize>()
            + self
                .retired
                .iter()
                .filter(|row| row.reading())
                .map(|row| row.bytes)
                .sum::<usize>()
    }

    pub(crate) fn can_track_material(&self, additional: usize) -> bool {
        self.materials.len() + self.retired.iter().filter(|row| row.reading()).count() + additional
            <= MAX_MATERIALS
    }

    pub(crate) fn fenced(&self) -> bool {
        self.fenced
    }

    pub(crate) fn remember_retired(&mut self, owner: Option<String>, sample: &TimelineSample) {
        self.retired.retain(RetiredMaterial::reading);
        self.retired.push(RetiredMaterial {
            owner,
            left: Arc::downgrade(&sample.left),
            right: Arc::downgrade(&sample.right),
            bytes: sample.byte_len(),
        });
    }

    pub(crate) fn record_graph_replacement(
        &mut self,
        previous: Option<&str>,
        incoming: Option<&str>,
        epoch: u64,
        fence: u64,
    ) {
        if previous != incoming {
            if let Some(previous) = previous {
                self.retirement_fences
                    .insert(previous.into(), (epoch, fence));
            }
        }
    }

    pub(crate) fn token(&mut self, prefix: &str) -> Result<String, TimelineMaterialError> {
        self.next_token = self
            .next_token
            .checked_add(1)
            .ok_or(TimelineMaterialError::TokenSpaceExhausted)?;
        Ok(format!("{prefix}-{}", self.next_token))
    }

    pub(crate) fn release(&mut self, lease: &str) {
        if let Some(lease) = self.leases.remove(lease) {
            for key in lease.keys {
                if let Some(row) = self.materials.get_mut(&key) {
                    row.pins -= 1;
                }
            }
        }
        // Failed reservations have no cached PCM worth keeping.
        self.materials
            .retain(|_, row| row.pins > 0 || row.sample.is_some());
    }

    pub(crate) fn close(&mut self, owner: &str) {
        self.owners.remove(owner);
        let leases: Vec<_> = self
            .leases
            .iter()
            .filter(|(_, row)| row.owner == owner)
            .map(|(token, _)| token.clone())
            .collect();
        for lease in leases {
            self.release(&lease);
        }
        let keys: Vec<_> = self
            .materials
            .keys()
            .filter(|key| key.owner == owner)
            .cloned()
            .collect();
        for key in keys {
            if let Some(row) = self.materials.remove(&key) {
                if let Some(sample) = row.sample {
                    self.remember_retired(Some(owner.into()), &sample);
                }
            }
        }
        self.retired.retain(RetiredMaterial::reading);
    }
}

impl TimelineSamplePool {
    pub(crate) fn timeline_lease_owner(&self, lease: &str) -> Result<&str, TimelineMaterialError> {
        let row = self
            .residency
            .leases
            .get(lease)
            .ok_or(TimelineMaterialError::LeaseClosed)?;
        if !self.residency.owners.contains(&row.owner) {
            return Err(TimelineMaterialError::OwnerClosed);
        }
        if row.keys.iter().any(|key| {
            self.residency
                .materials
                .get(key)
                .and_then(|entry| entry.sample.as_ref())
                .is_none()
        }) {
            return Err(TimelineMaterialError::LeaseHasPendingUploads);
        }
        Ok(&row.owner)
    }

    pub(crate) fn resolve_timeline_sample(
        &self,
        lease: Option<&str>,
        source: &str,
        version: Option<&str>,
    ) -> Result<(&TimelineSample, Option<&Arc<()>>), TimelineMaterialError> {
        let Some(lease) = lease else {
            if self.residency.fenced {
                return Err(TimelineMaterialError::LeaseRequired);
            }
            return self
                .get(source)
                .map(|sample| (sample, None))
                .ok_or_else(|| TimelineMaterialError::UnknownSample {
                    source: source.to_string(),
                });
        };
        let owner = self.timeline_lease_owner(lease)?;
        let version = version.ok_or(TimelineMaterialError::MaterialVersionRequired)?;
        let key = MaterialKey {
            owner: owner.into(),
            source_id: source.into(),
            version: version.into(),
        };
        let held = self
            .residency
            .leases
            .get(lease)
            .ok_or(TimelineMaterialError::LeaseClosed)?;
        if !held.keys.contains(&key) {
            return Err(TimelineMaterialError::MaterialOutsideLease);
        }
        self.residency
            .materials
            .get(&key)
            .and_then(|row| {
                row.sample
                    .as_ref()
                    .map(|sample| (sample, Some(&row.identity)))
            })
            .ok_or(TimelineMaterialError::MaterialNotResident)
    }

    pub(crate) fn prepare_timeline_materials(
        &mut self,
        owner: String,
        materials: Vec<MaterialDescriptor>,
    ) -> Result<Value, TimelineMaterialError> {
        if !self.residency.owners.contains(&owner) {
            return Err(TimelineMaterialError::OwnerClosed);
        }
        if self.residency.leases.len() >= MAX_LEASES || materials.len() > MAX_MATERIALS {
            return Err(TimelineMaterialError::LeaseCapacityExceeded);
        }
        self.residency.retired.retain(RetiredMaterial::reading);
        let mut keys = Vec::new();
        let mut unique = HashSet::new();
        let mut additional = 0usize;
        let mut additional_rows = 0usize;
        for descriptor in &materials {
            let bytes = descriptor.bytes()?;
            let key = MaterialKey {
                owner: owner.clone(),
                source_id: descriptor.source_id.clone(),
                version: descriptor.version.clone(),
            };
            if !unique.insert(key.clone()) {
                return Err(TimelineMaterialError::DuplicateDescriptor);
            }
            if let Some(row) = self.residency.materials.get(&key) {
                if row.descriptor != *descriptor {
                    return Err(TimelineMaterialError::VersionChangedShape);
                }
            } else {
                additional = additional
                    .checked_add(bytes)
                    .ok_or(TimelineMaterialError::ByteCountOverflow)?;
                additional_rows += 1;
            }
            keys.push(key);
        }
        // Admission plans reclaimable *allocations*, not map entries. A cached
        // row with an Arc reader still costs its bytes even after removal.
        let mut evictable: Vec<_> = self
            .residency
            .materials
            .iter()
            .filter(|(key, row)| {
                row.pins == 0
                    && !unique.contains(*key)
                    && row.sample.as_ref().is_some_and(|sample| {
                        Arc::strong_count(&sample.left) == 1
                            && (sample.right.is_empty() || Arc::strong_count(&sample.right) == 1)
                    })
            })
            .map(|(key, row)| {
                (
                    key.clone(),
                    row.touched,
                    row.descriptor.frames * row.descriptor.channels * 4,
                )
            })
            .collect();
        evictable.sort_by_key(|(_, touched, _)| *touched);
        let mut accounted = self
            .total_bytes()
            .checked_add(additional)
            .ok_or(TimelineMaterialError::ByteCountOverflow)?;
        let mut evictions = Vec::new();
        let row_count =
            self.residency.materials.len() + self.residency.retired.len() + additional_rows;
        for (key, _, bytes) in evictable {
            if accounted <= self.max_bytes() && row_count - evictions.len() <= MAX_MATERIALS {
                break;
            }
            accounted -= bytes;
            evictions.push(key);
        }
        if accounted > self.max_bytes() || row_count - evictions.len() > MAX_MATERIALS {
            return Err(TimelineMaterialError::WorkingSetOverBudget);
        }
        let lease = self.residency.token("lease")?;
        for key in evictions {
            self.residency.materials.remove(&key);
        }
        let mut missing = Vec::new();
        for (key, descriptor) in keys.iter().zip(materials) {
            let touched = self.residency.next_token;
            let row = self
                .residency
                .materials
                .entry(key.clone())
                .or_insert_with(|| MaterialEntry {
                    descriptor,
                    identity: Arc::new(()),
                    sample: None,
                    pins: 0,
                    touched,
                });
            row.pins += 1;
            row.touched = touched;
            if row.sample.is_none() {
                missing.push(row.descriptor.wire());
            }
        }
        self.residency
            .leases
            .insert(lease.clone(), MaterialLease { owner, keys });
        Ok(json!({"lease": lease, "missing": missing}))
    }
}
