use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::{Arc, Weak};

use super::super::legato::LegatoTransitionStore;
use super::super::types::*;
use super::super::zone::{SamplePool, ZoneMap};
use super::{LevainEngine, OpenSample, PendingSampleBank, RetiredBank};
use crate::levain::LEVAIN_SAMPLE_CHUNK_FLOATS;

thread_local! {
    static SHARED_SAMPLE_BANKS: RefCell<HashMap<String, Weak<SamplePool>>> =
        RefCell::new(HashMap::new());
}

impl OpenSample {
    fn remaining(&self) -> usize {
        self.total_floats - self.data.len()
    }

    /// Floats the host may write next: what is left, capped at one chunk.
    fn window(&self) -> usize {
        self.remaining().min(LEVAIN_SAMPLE_CHUNK_FLOATS)
    }
}

impl PendingSampleBank {
    fn new(instrument_id: &str) -> Self {
        Self {
            zone_map: ZoneMap::new(),
            sample_pool: Arc::new(SamplePool::new()),
            open_sample: None,
            zone_tables: None,
            instrument_id: instrument_id.to_owned(),
            num_articulations: 0,
            num_mics: 0,
            built: false,
            legato_transitions: LegatoTransitionStore::new(),
        }
    }
}

impl RetiredBank {
    /// Take the sounding bank's storage, whole, leaving the caller's empty
    /// replacements in place. Frees nothing.
    fn from_live(
        zone_map: ZoneMap,
        sample_pool: Arc<SamplePool>,
        legato_transitions: LegatoTransitionStore,
    ) -> Self {
        Self {
            _zone_map: zone_map,
            open_sample: None,
            _zone_tables: None,
            sample_pool: Some(sample_pool),
            draining: None,
            _legato_transitions: legato_transitions,
            _instrument_id: String::new(),
        }
    }

    /// Take a staged bank's storage, whole, without allocating or freeing.
    fn from_pending(pending: PendingSampleBank) -> Self {
        Self {
            _zone_map: pending.zone_map,
            open_sample: pending.open_sample,
            _zone_tables: pending.zone_tables,
            sample_pool: Some(pending.sample_pool),
            draining: None,
            _legato_transitions: pending.legato_transitions,
            _instrument_id: pending.instrument_id,
        }
    }

    /// Free up to `max_entries` PCM entries. Returns true once nothing PCM-sized remains.
    ///
    /// A pool a sibling instance still holds is only released by decrementing
    /// its count: the PCM stays alive for the sibling. A uniquely owned pool is
    /// unwrapped first (a registry `Weak` does not block that, and once
    /// unwrapped it can no longer be attached), then drained in steps.
    fn release_step(&mut self, max_entries: usize) -> bool {
        let mut remaining = max_entries.max(1);
        if let Some(open) = self.open_sample.take() {
            drop(open);
            remaining -= 1;
        }
        if let Some(shared) = self.sample_pool.take() {
            match Arc::try_unwrap(shared) {
                Ok(pool) => self.draining = Some(pool),
                Err(still_shared) => drop(still_shared),
            }
        }
        match self.draining.as_mut() {
            // release_entries normalizes zero to one, so an exhausted budget
            // only observes the pool; it must not ask it to release anything.
            Some(pool) if remaining == 0 => pool.is_empty(),
            Some(pool) => pool.release_entries(remaining) == 0,
            None => true,
        }
    }
}

impl LevainEngine {
    // -----------------------------------------------------------------------
    // Sample loading (call from main thread before audio starts)
    // -----------------------------------------------------------------------

    /// Add a sample to the uniquely-owned loading bank. Returns `None` once
    /// the bank is shared or its identifiers/byte count exceed the ABI, and
    /// while a chunked upload is open: that sample already holds the next id,
    /// so adding another would take it and leave the upload unsealable.
    pub fn add_sample(
        &mut self,
        data: Vec<f32>,
        frame_count: u32,
        channels: u8,
        sample_rate: f32,
    ) -> Option<SampleId> {
        let sample_pool = match self.pending_sample_bank.as_mut() {
            Some(pending) if pending.open_sample.is_some() => return None,
            Some(pending) => &mut pending.sample_pool,
            None => &mut self.sample_pool,
        };
        Arc::get_mut(sample_pool)?.add(data, frame_count, channels, sample_rate)
    }

    /// Start uploading a sample into the staged bank, reserving storage for all
    /// of its PCM now. Returns the id it will have once sealed.
    ///
    /// The reservation is the only allocation an upload makes (plus the pool's
    /// entry table growing by one slot, amortised): the chunks that follow copy
    /// into it and allocate nothing, so no single host message copies more than
    /// `LEVAIN_SAMPLE_CHUNK_FLOATS` floats. Refuses, with nothing reserved,
    /// when no bank is staged, a sample is already open, the bank's pool is
    /// shared, the id or byte count exceeds the ABI, `channels` is zero, or the
    /// storage cannot be had.
    pub fn begin_sample(
        &mut self,
        frame_count: u32,
        channels: u8,
        sample_rate: f32,
    ) -> Option<SampleId> {
        let pending = self.pending_sample_bank.as_mut()?;
        if pending.open_sample.is_some() || channels == 0 {
            return None;
        }
        let total_floats = usize::try_from(frame_count)
            .ok()?
            .checked_mul(usize::from(channels))?;
        let id = Arc::get_mut(&mut pending.sample_pool)?.admit(total_floats)?;
        let mut data = Vec::new();
        data.try_reserve_exact(total_floats).ok()?;
        pending.open_sample = Some(OpenSample {
            id,
            data,
            frame_count,
            channels,
            sample_rate,
            total_floats,
        });
        Some(id)
    }

    /// Where the host writes the next chunk of the open sample, and how many
    /// floats it may write there: what is left, at most one chunk. `None` when
    /// `sample_id` is not the open sample. The pointer is valid until the next
    /// call that touches the staged bank; nothing is written until the host
    /// writes it and calls `commit_sample_frames`.
    pub fn sample_write_window(&mut self, sample_id: SampleId) -> Option<(*mut f32, usize)> {
        let open = self.open_sample_mut(sample_id)?;
        let window = open.window();
        Some((open.data.spare_capacity_mut().as_mut_ptr().cast(), window))
    }

    /// Count `float_count` floats the host wrote at `sample_write_window`'s
    /// pointer as part of the open sample. Refuses (false), changing nothing,
    /// when `sample_id` is not the open sample or `float_count` exceeds the
    /// window.
    ///
    /// # Safety
    ///
    /// The caller must have initialised `float_count` floats starting at the
    /// pointer `sample_write_window` returned for this sample, and written
    /// nothing since the bank was last touched.
    pub unsafe fn commit_sample_frames(&mut self, sample_id: SampleId, float_count: usize) -> bool {
        let Some(open) = self.open_sample_mut(sample_id) else {
            return false;
        };
        if float_count > open.window() {
            return false;
        }
        // SAFETY: `float_count` fits the spare capacity (the window is at most
        // `total_floats - len`, and `try_reserve_exact` reserved at least
        // `total_floats`), and the caller promises it initialised those floats.
        // Every bit pattern is a valid `f32`.
        unsafe { open.data.set_len(open.data.len() + float_count) };
        true
    }

    /// Publish the open sample into the staged bank's pool once every float is
    /// written. Allocates and frees nothing: the table slot was reserved at
    /// `begin_sample`. Refuses (false) for another id, a short sample, or a
    /// pool that became shared; the sample then stays open.
    pub fn seal_sample(&mut self, sample_id: SampleId) -> bool {
        let Some(pending) = self.pending_sample_bank.as_mut() else {
            return false;
        };
        let Some(open) = pending.open_sample.as_ref() else {
            return false;
        };
        if open.id != sample_id || open.data.len() != open.total_floats {
            return false;
        }
        let Some(pool) = Arc::get_mut(&mut pending.sample_pool) else {
            return false;
        };
        // The id the pool would assign must still be the one begun; checked
        // before the sample is taken, so a refusal leaves it open untouched.
        if SampleId::try_from(pool.len()) != Ok(sample_id) {
            return false;
        }
        let Some(open) = pending.open_sample.take() else {
            return false;
        };
        pool.add(open.data, open.frame_count, open.channels, open.sample_rate) == Some(sample_id)
    }

    fn open_sample_mut(&mut self, sample_id: SampleId) -> Option<&mut OpenSample> {
        self.pending_sample_bank
            .as_mut()?
            .open_sample
            .as_mut()
            .filter(|open| open.id == sample_id)
    }

    /// Start staging a replacement bank. Frees any bank a previous commit
    /// retired, so the retired slot is empty again by the time this bank commits.
    pub fn begin_sample_bank(&mut self, instrument_id: &str) {
        self.retired_bank = None;
        self.pending_sample_bank = Some(PendingSampleBank::new(instrument_id));
    }

    /// Discard the staged bank without changing the sounding one. Runs on the
    /// audio thread in the worklet, so it neither allocates nor frees: the
    /// staged bank moves into the retired slot, whole, for
    /// `release_retired_bank` to free. A sample caught mid-upload goes with it
    /// (its first release step frees it). Returns true when it retired a bank.
    ///
    /// `begin_sample_bank` empties the slot and a commit consumes the staged
    /// bank, so the slot is empty here unless a host skipped its release. Then
    /// the older bank is freed in this call, as `begin_sample_bank` would.
    pub fn abort_sample_bank(&mut self) -> bool {
        let Some(pending) = self.pending_sample_bank.take() else {
            return false;
        };
        self.retired_bank = None;
        self.retired_bank = Some(RetiredBank::from_pending(pending));
        true
    }

    /// Attach immutable PCM already published by another instance in this
    /// rendering thread. Zones, voices, parameters, and realism stay local.
    /// Refuses once the staged bank holds PCM of its own, so attaching can
    /// never drop staged samples in one call.
    pub fn attach_sample_bank(&mut self, bank_key: &str) -> bool {
        let shared = SHARED_SAMPLE_BANKS.with(|banks| {
            let mut banks = banks.borrow_mut();
            banks.retain(|_, bank| bank.strong_count() > 0);
            let shared = banks.get(bank_key).and_then(Weak::upgrade);
            shared
        });
        let Some(shared) = shared else {
            return false;
        };
        let Some(pending) = self.pending_sample_bank.as_mut() else {
            return false;
        };
        if !pending.sample_pool.is_empty() || pending.open_sample.is_some() {
            return false;
        }
        pending.sample_pool = shared;
        true
    }

    /// Publish this instance's complete immutable PCM pool under `bank_key`.
    /// The registry stores a weak reference so it never owns bank lifetime.
    pub fn publish_sample_bank(&self, bank_key: &str) -> bool {
        let sample_pool = self
            .pending_sample_bank
            .as_ref()
            .map_or(&self.sample_pool, |pending| &pending.sample_pool);
        if bank_key.is_empty() || sample_pool.is_empty() {
            return false;
        }
        SHARED_SAMPLE_BANKS.with(|banks| {
            let mut banks = banks.borrow_mut();
            banks.retain(|_, bank| bank.strong_count() > 0);
            if let Some(existing) = banks.get(bank_key).and_then(Weak::upgrade) {
                return Arc::ptr_eq(&existing, sample_pool);
            }
            banks.insert(bank_key.to_owned(), Arc::downgrade(sample_pool));
            true
        })
    }

    /// Activate the staged bank. Runs on the audio thread in the worklet, so it
    /// neither allocates nor frees: every piece of storage is swapped with the
    /// staged bank's, and the displaced bank moves into the single retired slot
    /// for `release_retired_bank` (or the next `begin_sample_bank`) to free.
    /// Refuses, leaving the bank staged, while the slot is still occupied.
    pub fn commit_sample_bank(&mut self) -> bool {
        if self.retired_bank.is_some() {
            return false;
        }
        let Some(mut pending) = self.pending_sample_bank.take() else {
            return false;
        };
        if !pending.built || pending.sample_pool.is_empty() || pending.open_sample.is_some() {
            self.pending_sample_bank = Some(pending);
            return false;
        }

        for voice in &mut self.voice_pool.voices {
            voice.active = false;
            voice.cancel_pending_attack();
        }
        self.auto_divisi.clear();
        std::mem::swap(&mut self.zone_map, &mut pending.zone_map);
        std::mem::swap(&mut self.sample_pool, &mut pending.sample_pool);
        std::mem::swap(
            &mut self.legato.transitions,
            &mut pending.legato_transitions,
        );
        self.num_articulations = pending.num_articulations;
        // Mic position settings are left alone: hosts send them before the
        // bank loads, and a bank swap is not a mixer reset.
        self.num_mics = pending.num_mics;
        self.apply_instrument(&pending.instrument_id);
        for (realism, tone) in self.realism.iter_mut().zip(self.tone.iter_mut()) {
            realism.reset();
            tone.reset();
        }
        self.fallback.enabled = false;
        self.retired_bank = Some(RetiredBank::from_pending(pending));
        true
    }

    /// Move the sounding bank into the retired slot so `release_retired_bank`
    /// can free it in bounded steps before the engine itself is dropped.
    /// Only for an engine that will never render again: the voices are
    /// silenced and the engine is left with an empty bank. Frees nothing and
    /// allocates only the empty replacement pool's `Arc`, whatever the bank's
    /// size. Refuses (false) while the slot is occupied, so no bank is dropped
    /// here, or when the sounding pool holds no PCM, so there is nothing to
    /// retire.
    pub fn retire_sample_bank(&mut self) -> bool {
        if self.retired_bank.is_some() || self.sample_pool.is_empty() {
            return false;
        }
        for voice in &mut self.voice_pool.voices {
            voice.active = false;
            voice.cancel_pending_attack();
        }
        self.auto_divisi.clear();
        let zone_map = std::mem::take(&mut self.zone_map);
        let sample_pool = std::mem::replace(&mut self.sample_pool, Arc::new(SamplePool::new()));
        let legato_transitions = std::mem::take(&mut self.legato.transitions);
        self.retired_bank = Some(RetiredBank::from_live(
            zone_map,
            sample_pool,
            legato_transitions,
        ));
        true
    }

    /// Whether a committed-over bank is still waiting to be freed.
    pub fn has_retired_bank(&self) -> bool {
        self.retired_bank.is_some()
    }

    /// Free the retired bank in bounded steps. Each call frees at most
    /// `max_entries` PCM entries (at least one, so every call progresses) and
    /// returns true once the slot is empty. A pool a sibling instance still
    /// shares is only released by decrementing its count.
    pub fn release_retired_bank(&mut self, max_entries: usize) -> bool {
        let Some(retired) = self.retired_bank.as_mut() else {
            return true;
        };
        if !retired.release_step(max_entries) {
            return false;
        }
        self.retired_bank = None;
        true
    }

    pub fn sample_bank_bytes(&self) -> usize {
        self.sample_pool.decoded_bytes()
    }
}
