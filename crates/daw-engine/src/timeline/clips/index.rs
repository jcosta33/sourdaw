use super::{TimelineClip, MAX_TRACK_CLIPS};

const CLIP_SLOT_NONE: u16 = u16::MAX;
pub(in crate::timeline) const CLIP_INDEX_CAPACITY: usize = MAX_TRACK_CLIPS * 2;
const CLIP_INDEX_MASK: usize = CLIP_INDEX_CAPACITY - 1;

const _: () = {
    assert!(MAX_TRACK_CLIPS < CLIP_SLOT_NONE as usize);
    assert!(CLIP_INDEX_CAPACITY.is_power_of_two());
    assert!(CLIP_INDEX_CAPACITY > MAX_TRACK_CLIPS);
};

#[inline]
pub(in crate::timeline) fn clip_id_bucket(clip_id: usize) -> usize {
    let mut x = clip_id as u64;
    x ^= x >> 30;
    x = x.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x ^= x >> 27;
    x = x.wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^= x >> 31;
    (x as usize) & CLIP_INDEX_MASK
}

pub(in crate::timeline) struct ClipSlot {
    clip: Option<Box<TimelineClip>>,
    prev: u16,
    next: u16,
}

impl ClipSlot {
    const EMPTY: Self = Self {
        clip: None,
        prev: CLIP_SLOT_NONE,
        next: CLIP_SLOT_NONE,
    };
}

#[derive(Clone, Copy)]
struct ClipIndexEntry {
    clip_id: usize,
    slot: u16,
}

impl ClipIndexEntry {
    const EMPTY: Self = Self {
        clip_id: 0,
        slot: CLIP_SLOT_NONE,
    };
}

pub(in crate::timeline) enum InsertClipError {
    DuplicateId,
    Full,
}

/// Fixed-capacity, insertion-ordered clip container with O(1) lookup, insert,
/// and tombstone-free removal for arbitrary clip IDs.
///
/// Storage is allocated once on the control thread: `slots` holds an intrusive
/// doubly-linked list in insertion order plus an intrusive free list (reusing
/// `next`), while `index` is a boxed open-addressed slice at load factor <= 0.5
/// that cannot grow on the audio thread.
pub(in crate::timeline) struct TrackClips {
    pub(in crate::timeline) slots: Vec<ClipSlot>,
    index: Box<[ClipIndexEntry]>,
    head: u16,
    tail: u16,
    free_head: u16,
    len: usize,
    #[cfg(test)]
    pub(in crate::timeline) probe_steps: usize,
}

impl TrackClips {
    pub(in crate::timeline) fn new() -> Self {
        Self {
            slots: Vec::with_capacity(MAX_TRACK_CLIPS),
            index: vec![ClipIndexEntry::EMPTY; CLIP_INDEX_CAPACITY].into_boxed_slice(),
            head: CLIP_SLOT_NONE,
            tail: CLIP_SLOT_NONE,
            free_head: CLIP_SLOT_NONE,
            len: 0,
            #[cfg(test)]
            probe_steps: 0,
        }
    }

    #[cfg(test)]
    pub(in crate::timeline) fn len(&self) -> usize {
        self.len
    }

    #[cfg(test)]
    pub(in crate::timeline) fn is_empty(&self) -> bool {
        self.len == 0
    }

    #[cfg(test)]
    pub(in crate::timeline) fn front(&self) -> Option<&TimelineClip> {
        if self.head == CLIP_SLOT_NONE {
            return None;
        }
        self.slots[self.head as usize].clip.as_deref()
    }

    pub(in crate::timeline) fn find_slot(&self, clip_id: usize) -> Option<u16> {
        let mut bucket = clip_id_bucket(clip_id);
        loop {
            let entry = self.index[bucket];
            if entry.slot == CLIP_SLOT_NONE {
                return None;
            }
            if entry.clip_id == clip_id {
                return Some(entry.slot);
            }
            bucket = (bucket + 1) & CLIP_INDEX_MASK;
        }
    }

    pub(in crate::timeline) fn get(&self, clip_id: usize) -> Option<&TimelineClip> {
        let slot = self.find_slot(clip_id)?;
        self.slots[slot as usize].clip.as_deref()
    }

    pub(in crate::timeline) fn get_mut(&mut self, clip_id: usize) -> Option<&mut TimelineClip> {
        let mut bucket = clip_id_bucket(clip_id);
        let slot = loop {
            #[cfg(test)]
            {
                self.probe_steps += 1;
            }
            let entry = self.index[bucket];
            if entry.slot == CLIP_SLOT_NONE {
                return None;
            }
            if entry.clip_id == clip_id {
                break entry.slot;
            }
            bucket = (bucket + 1) & CLIP_INDEX_MASK;
        };
        self.slots[slot as usize].clip.as_deref_mut()
    }

    pub(in crate::timeline) fn insert(
        &mut self,
        clip: Box<TimelineClip>,
    ) -> Result<(), (InsertClipError, Box<TimelineClip>)> {
        let clip_id = clip.clip_id;
        let mut bucket = clip_id_bucket(clip_id);
        loop {
            #[cfg(test)]
            {
                self.probe_steps += 1;
            }
            let entry = self.index[bucket];
            if entry.slot == CLIP_SLOT_NONE {
                break;
            }
            if entry.clip_id == clip_id {
                return Err((InsertClipError::DuplicateId, clip));
            }
            bucket = (bucket + 1) & CLIP_INDEX_MASK;
        }

        if self.len == MAX_TRACK_CLIPS {
            return Err((InsertClipError::Full, clip));
        }

        let slot_index = if self.free_head != CLIP_SLOT_NONE {
            let index = self.free_head;
            let slot = &mut self.slots[index as usize];
            debug_assert!(slot.clip.is_none());
            self.free_head = slot.next;
            index
        } else {
            debug_assert!(self.slots.len() < self.slots.capacity());
            let index = self.slots.len() as u16;
            self.slots.push(ClipSlot::EMPTY);
            index
        };

        let old_tail = self.tail;
        let slot = &mut self.slots[slot_index as usize];
        slot.clip = Some(clip);
        slot.prev = old_tail;
        slot.next = CLIP_SLOT_NONE;
        if old_tail != CLIP_SLOT_NONE {
            self.slots[old_tail as usize].next = slot_index;
        } else {
            self.head = slot_index;
        }
        self.tail = slot_index;

        self.index[bucket] = ClipIndexEntry {
            clip_id,
            slot: slot_index,
        };
        self.len += 1;
        Ok(())
    }

    pub(in crate::timeline) fn remove(&mut self, clip_id: usize) -> Option<Box<TimelineClip>> {
        let mut bucket = clip_id_bucket(clip_id);
        let slot_index = loop {
            #[cfg(test)]
            {
                self.probe_steps += 1;
            }
            let entry = self.index[bucket];
            if entry.slot == CLIP_SLOT_NONE {
                return None;
            }
            if entry.clip_id == clip_id {
                break entry.slot;
            }
            bucket = (bucket + 1) & CLIP_INDEX_MASK;
        };

        // Tombstone-free backward-shift deletion keeps probe chains short under
        // sustained arbitrary add/remove churn.
        let mut hole = bucket;
        let mut scan = (hole + 1) & CLIP_INDEX_MASK;
        loop {
            #[cfg(test)]
            {
                self.probe_steps += 1;
            }
            let entry = self.index[scan];
            if entry.slot == CLIP_SLOT_NONE {
                self.index[hole] = ClipIndexEntry::EMPTY;
                break;
            }
            let home = clip_id_bucket(entry.clip_id);
            let dist_hole = hole.wrapping_sub(home) & CLIP_INDEX_MASK;
            let dist_scan = scan.wrapping_sub(home) & CLIP_INDEX_MASK;
            if dist_hole < dist_scan {
                self.index[hole] = entry;
                hole = scan;
            }
            scan = (scan + 1) & CLIP_INDEX_MASK;
        }

        let (clip, prev, next) = {
            let slot = &mut self.slots[slot_index as usize];
            (slot.clip.take(), slot.prev, slot.next)
        };
        if prev != CLIP_SLOT_NONE {
            self.slots[prev as usize].next = next;
        } else {
            self.head = next;
        }
        if next != CLIP_SLOT_NONE {
            self.slots[next as usize].prev = prev;
        } else {
            self.tail = prev;
        }

        let slot = &mut self.slots[slot_index as usize];
        slot.prev = CLIP_SLOT_NONE;
        slot.next = self.free_head;
        self.free_head = slot_index;
        self.len -= 1;
        clip
    }

    pub(in crate::timeline) fn iter(&self) -> TrackClipsIter<'_> {
        TrackClipsIter {
            slots: &self.slots,
            current: self.head,
        }
    }

    pub(in crate::timeline) fn for_each_mut(&mut self, mut visit: impl FnMut(&mut TimelineClip)) {
        let mut current = self.head;
        while current != CLIP_SLOT_NONE {
            let slot = &mut self.slots[current as usize];
            let next = slot.next;
            if let Some(clip) = slot.clip.as_deref_mut() {
                visit(clip);
            }
            current = next;
        }
    }

    #[cfg(test)]
    pub(in crate::timeline) fn reset_probe_steps(&mut self) {
        self.probe_steps = 0;
    }

    #[cfg(test)]
    pub(in crate::timeline) const fn probe_steps(&self) -> usize {
        self.probe_steps
    }
}

pub(in crate::timeline) struct TrackClipsIter<'a> {
    slots: &'a [ClipSlot],
    current: u16,
}

impl<'a> Iterator for TrackClipsIter<'a> {
    type Item = &'a TimelineClip;

    fn next(&mut self) -> Option<Self::Item> {
        if self.current == CLIP_SLOT_NONE {
            return None;
        }
        let slot = &self.slots[self.current as usize];
        self.current = slot.next;
        slot.clip.as_deref()
    }
}
