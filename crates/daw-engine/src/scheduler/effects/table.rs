//! The fixed-capacity scheduler effect table and its O(1) slot indexes.

use crate::timeline::MAX_BUS_DEVICES;
use crate::timeline::MAX_TIMELINE_BUSES;
use crate::timeline::MAX_TIMELINE_TRACKS;
use crate::timeline::MAX_TRACK_DEVICES;

pub(crate) const RETIREMENT_QUEUE_CAPACITY: usize = 257;

/// The chain slots the timeline itself admits: every track's device chain
/// plus every bus's. The strip admission rules enforce this product-wide —
/// tracks and buses are counted, and each chain is capped at
/// [`MAX_TRACK_DEVICES`]/[`MAX_BUS_DEVICES`] — so this is the ceiling on the
/// table's timeline population, derived rather than chosen.
pub const TIMELINE_CHAIN_SLOT_BUDGET: usize =
    MAX_TIMELINE_TRACKS * MAX_TRACK_DEVICES + MAX_TIMELINE_BUSES * MAX_BUS_DEVICES;

/// The session's reserve for engine-owned hosted plugin instances: the
/// `AddHostedPlugin` registrations `load_plugin` makes, one per
/// external-plugin device in the project.
///
/// No ceiling on them is enumerable from this crate: the host holds them in an
/// unbounded map keyed by instance id, and an external-plugin device list has
/// no per-strip cap of its own. So the engine states the limit itself: 128
/// instances at once, named here and checked control-side by `load_plugin`
/// (`sourdaw-native`) where the refusal reaches the user instead of dying as
/// a counter on the callback. A session past 128 hosted plugins is past any
/// professional session's scale — each instance is a native plugin library —
/// and the refusal names the limit.
pub const HOSTED_PLUGIN_RESERVE: usize = 128;

/// The session's reserve for Crumbs input-capture slots: the registration
/// `create_crumbs` makes for the panel's record feed, one per live instance.
///
/// The app renders exactly one Crumbs panel, and re-pointing it at another
/// device tears the old instance down asynchronously while the new one is
/// already being created, so two slots can be live at once. The gate the
/// reserve enforces is the host's instance map: `create_crumbs`
/// (`sourdaw-native`) refuses while the map holds the reserve's count.
/// Because a destroy removes its map entry before the engine slot's
/// retirement has drained, re-points inside that teardown window can admit a
/// third engine slot past the gate — at that extreme the engine's own
/// callback-time capacity check is the last line, as it is for every
/// population.
pub const CRUMBS_CAPTURE_RESERVE: usize = 2;

/// The fixed capacity of the scheduler's effect table. Every registration the
/// product can hold at once shares this one table, and the capacity is the
/// sum of its three populations, each bounded by a named term:
///
/// - the timeline's chain devices, at [`TIMELINE_CHAIN_SLOT_BUDGET`] — the
///   product's own strip admission rules;
/// - engine-owned hosted plugin instances, at [`HOSTED_PLUGIN_RESERVE`];
/// - Crumbs input-capture slots, at [`CRUMBS_CAPTURE_RESERVE`].
///
/// Sizing against what the product permits is the contract: the table once
/// held a flat 128 while the timeline admitted 6144 chain slots, so a project
/// four-devices-deep on 32 tracks exhausted it, and with it full the Crumbs
/// panel could not even open. The reserve terms state their own bounds where
/// no code enumerates them, so the ceiling is discoverable before it is hit.
///
/// The table is built once with this capacity and never grown: a push past it
/// is refused and counted — growing the vector inside the audio deadline is
/// the allocation the audio thread may not perform — and `ActiveEffect` is
/// large enough (its plugin core, MIDI buffer, and parameter queue all live
/// inline) that the reservation itself scales with the ceiling, which is why
/// the ceiling stops at what the product permits rather than somewhere beyond
/// it. Every per-id operation over a table this size is O(1) by
/// construction: the [`IdSlotIndex`] resolves ids to slots, and
/// `remove_effect` swaps the table's tail into the vacated slot instead of
/// moving the inline entries behind it, so no memmove of `ActiveEffect`s
/// ever runs on the callback at any population this ceiling admits.
///
/// The audio thread's refusal is the last line, not the reported one: it is a
/// counter, and a device refused there is a device the user never sees in the
/// chain. Control-side callers must hold the session below this ceiling
/// themselves, where a refusal can be returned — which is why the constant is
/// public.
pub const EFFECT_TABLE_CAPACITY: usize =
    TIMELINE_CHAIN_SLOT_BUDGET + HOSTED_PLUGIN_RESERVE + CRUMBS_CAPTURE_RESERVE;

/// One node of [`IdSlotIndex`]'s fixed-depth binary radix trie. Child and slot
/// handles are one-based, keeping zero available as the empty sentinel.
#[derive(Clone, Copy, Default)]
pub(in crate::scheduler) struct RadixNode {
    children: [u32; 2],
    slot_plus_one: u32,
    next_free: u32,
}

/// A fixed-preallocated id-to-slot trie for callback lookup and mutation.
///
/// Every operation follows at most `usize::BITS` id bits. Nodes are allocated
/// only from storage reserved before the callback starts; deletion prunes dead
/// suffixes into a free list, so churn reuses nodes rather than consuming the
/// reservation. This makes lookup, insert, and set-slot bounded by one radix
/// walk and delete by a lookup plus a reverse pruning walk.
///
/// An insert whose path the reservation cannot hold is refused before it
/// touches the trie, so the node storage never grows on the callback and a
/// refusal leaves every other mapping intact.
pub(in crate::scheduler) struct IdSlotIndex {
    pub(in crate::scheduler) nodes: Vec<RadixNode>,
    pub(in crate::scheduler) free_head: u32,
    pub(in crate::scheduler) free_len: usize,
    #[cfg(test)]
    pub(in crate::scheduler) last_delete_steps: usize,
}

impl IdSlotIndex {
    pub(in crate::scheduler) fn reserved(population: usize) -> Self {
        let node_capacity = 1 + population * usize::BITS as usize;
        let mut nodes = Vec::with_capacity(node_capacity);
        nodes.push(RadixNode::default());
        Self {
            nodes,
            free_head: 0,
            free_len: 0,
            #[cfg(test)]
            last_delete_steps: 0,
        }
    }

    /// Whether the reservation can hold the nodes `id`'s path still lacks:
    /// the free list plus the reserved storage never yet used.
    pub(in crate::scheduler) fn has_room_for(&self, id: usize) -> bool {
        let spare_nodes = self.free_len + (self.nodes.capacity() - self.nodes.len());
        let mut node_index = 0;
        for depth in 0..usize::BITS {
            let bit = Self::bit_at(id, depth);
            match Self::child_index(&self.nodes[node_index], bit) {
                Some(child) => node_index = child,
                None => return (usize::BITS - depth) as usize <= spare_nodes,
            }
        }
        true
    }

    #[inline]
    pub(in crate::scheduler) fn bit_at(id: usize, depth: u32) -> usize {
        (id >> (usize::BITS - 1 - depth)) & 1
    }

    #[inline]
    pub(in crate::scheduler) fn child_index(node: &RadixNode, bit: usize) -> Option<usize> {
        let child = node.children[bit];
        if child == 0 {
            None
        } else {
            Some(child as usize - 1)
        }
    }

    #[inline]
    pub(in crate::scheduler) fn lookup(&self, id: usize) -> Option<usize> {
        let mut node_index = 0;
        for depth in 0..usize::BITS {
            let bit = Self::bit_at(id, depth);
            node_index = Self::child_index(&self.nodes[node_index], bit)?;
        }
        let slot_plus_one = self.nodes[node_index].slot_plus_one;
        if slot_plus_one == 0 {
            None
        } else {
            Some(slot_plus_one as usize - 1)
        }
    }

    /// Map `id` to `slot`, answering `false` when the id is already mapped or
    /// the reservation cannot hold its path; either refusal leaves the trie
    /// exactly as it was.
    pub(in crate::scheduler) fn insert(&mut self, id: usize, slot: usize) -> bool {
        if !self.has_room_for(id) {
            return false;
        }
        let mut node_index = 0;
        for depth in 0..usize::BITS {
            let bit = Self::bit_at(id, depth);
            let child = self.nodes[node_index].children[bit];
            node_index = if child == 0 {
                let child_index = self.take_node();
                self.nodes[node_index].children[bit] = child_index as u32 + 1;
                child_index
            } else {
                child as usize - 1
            };
        }
        let node = &mut self.nodes[node_index];
        if node.slot_plus_one != 0 {
            return false;
        }
        node.slot_plus_one = slot as u32 + 1;
        true
    }

    pub(in crate::scheduler) fn set_slot(&mut self, id: usize, slot: usize) {
        let mut node_index = 0;
        for depth in 0..usize::BITS {
            let bit = Self::bit_at(id, depth);
            let Some(child) = Self::child_index(&self.nodes[node_index], bit) else {
                debug_assert!(false, "repointing an id the index does not hold");
                return;
            };
            node_index = child;
        }
        let node = &mut self.nodes[node_index];
        debug_assert!(
            node.slot_plus_one != 0,
            "repointing an id the index does not hold"
        );
        if node.slot_plus_one != 0 {
            node.slot_plus_one = slot as u32 + 1;
        }
    }

    pub(in crate::scheduler) fn delete(&mut self, id: usize) -> Option<usize> {
        let mut path = [0usize; usize::BITS as usize];
        let mut node_index = 0;
        for depth in 0..usize::BITS {
            path[depth as usize] = node_index;
            let bit = Self::bit_at(id, depth);
            node_index = Self::child_index(&self.nodes[node_index], bit)?;
        }
        let slot_plus_one = self.nodes[node_index].slot_plus_one;
        if slot_plus_one == 0 {
            return None;
        }
        self.nodes[node_index].slot_plus_one = 0;

        #[cfg(test)]
        {
            self.last_delete_steps = usize::BITS as usize;
        }
        for depth in (0..usize::BITS).rev() {
            let child = node_index;
            if self.nodes[child].slot_plus_one != 0 || self.nodes[child].children != [0, 0] {
                break;
            }
            let parent = path[depth as usize];
            let bit = Self::bit_at(id, depth);
            self.nodes[parent].children[bit] = 0;
            self.release_node(child);
            node_index = parent;
            #[cfg(test)]
            {
                self.last_delete_steps += 1;
            }
        }
        Some(slot_plus_one as usize - 1)
    }

    pub(in crate::scheduler) fn take_node(&mut self) -> usize {
        if self.free_head != 0 {
            let node_index = self.free_head as usize - 1;
            self.free_head = self.nodes[node_index].next_free;
            self.free_len -= 1;
            self.nodes[node_index] = RadixNode::default();
            return node_index;
        }
        debug_assert!(
            self.nodes.len() < self.nodes.capacity(),
            "insert checked the reservation could hold this path before walking it"
        );
        let node_index = self.nodes.len();
        self.nodes.push(RadixNode::default());
        node_index
    }

    pub(in crate::scheduler) fn release_node(&mut self, node_index: usize) {
        self.nodes[node_index] = RadixNode {
            next_free: self.free_head,
            ..RadixNode::default()
        };
        self.free_head = node_index as u32 + 1;
        self.free_len += 1;
    }
}

/// A fixed-capacity unordered slot set with O(1) insertion, removal, and
/// swap-remove relocation. It is used only for work whose ordering is not
/// observable: parameter queues and pending-MIDI cleanup.
pub(in crate::scheduler) struct SlotWorkSet {
    pub(in crate::scheduler) slots: Vec<usize>,
    pub(in crate::scheduler) positions: Vec<u32>,
}

impl SlotWorkSet {
    pub(in crate::scheduler) fn reserved(capacity: usize) -> Self {
        Self {
            slots: Vec::with_capacity(capacity),
            positions: vec![0; capacity],
        }
    }

    pub(in crate::scheduler) fn insert(&mut self, slot: usize) {
        if self.positions[slot] != 0 {
            return;
        }
        debug_assert!(
            self.slots.len() < self.slots.capacity(),
            "work set exhausted"
        );
        self.slots.push(slot);
        self.positions[slot] = self.slots.len() as u32;
    }

    pub(in crate::scheduler) fn remove(&mut self, slot: usize) {
        let position = self.positions[slot];
        if position == 0 {
            return;
        }
        let index = position as usize - 1;
        self.slots.swap_remove(index);
        if let Some(&moved) = self.slots.get(index) {
            self.positions[moved] = index as u32 + 1;
        }
        self.positions[slot] = 0;
    }

    pub(in crate::scheduler) fn move_slot(&mut self, from: usize, to: usize) {
        if from == to || self.positions[from] == 0 {
            return;
        }
        let position = self.positions[from];
        self.slots[position as usize - 1] = to;
        self.positions[to] = position;
        self.positions[from] = 0;
    }
}

#[derive(Clone, Copy, Default)]
pub(in crate::scheduler) struct MasterLink {
    pub(in crate::scheduler) previous: u32,
    pub(in crate::scheduler) next: u32,
    pub(in crate::scheduler) member: bool,
}

/// An intrusive, slot-addressed master insert chain. Its links live beside the
/// table rather than in effects, so an effect swap only repairs constant-size
/// link endpoints and never changes audible insertion order.
pub(in crate::scheduler) struct MasterWorkList {
    pub(in crate::scheduler) links: Vec<MasterLink>,
    pub(in crate::scheduler) head: u32,
    pub(in crate::scheduler) tail: u32,
}

impl MasterWorkList {
    pub(in crate::scheduler) fn reserved(capacity: usize) -> Self {
        Self {
            links: vec![MasterLink::default(); capacity],
            head: 0,
            tail: 0,
        }
    }

    pub(in crate::scheduler) fn append(&mut self, slot: usize) {
        if self.links[slot].member {
            return;
        }
        let handle = slot as u32 + 1;
        self.links[slot] = MasterLink {
            previous: self.tail,
            next: 0,
            member: true,
        };
        if self.tail == 0 {
            self.head = handle;
        } else {
            self.links[self.tail as usize - 1].next = handle;
        }
        self.tail = handle;
    }

    pub(in crate::scheduler) fn remove(&mut self, slot: usize) {
        let link = self.links[slot];
        if !link.member {
            return;
        }
        if link.previous == 0 {
            self.head = link.next;
        } else {
            self.links[link.previous as usize - 1].next = link.next;
        }
        if link.next == 0 {
            self.tail = link.previous;
        } else {
            self.links[link.next as usize - 1].previous = link.previous;
        }
        self.links[slot] = MasterLink::default();
    }

    pub(in crate::scheduler) fn move_slot(&mut self, from: usize, to: usize) {
        if from == to {
            return;
        }
        let link = self.links[from];
        self.links[from] = MasterLink::default();
        if !link.member {
            return;
        }
        let handle = to as u32 + 1;
        self.links[to] = link;
        if link.previous == 0 {
            self.head = handle;
        } else {
            self.links[link.previous as usize - 1].next = handle;
        }
        if link.next == 0 {
            self.tail = handle;
        } else {
            self.links[link.next as usize - 1].previous = handle;
        }
    }
}
