//! Parameter writes waiting for a later `process` call, for both formats.

use crate::traits::{HostParameterOrigin, HostParameterUpdate};

/// One value per parameter, in the order first held.
///
/// The engine drains a block's writes from its pending queue before handing
/// them over, so a block the plugin was not handed, or failed to process, is
/// the only place they exist.
///
/// A write from a block the plugin was never handed goes with the next block.
/// A write from a failed call waits for a `process` call to succeed first, and
/// its holder drops it if the block that then carries it fails too: a value
/// the plugin cannot process must not fail every block after it.
///
/// Touched only through the wrapper's `&mut self` — by the thread that runs
/// its blocks, or by the control path holding it exclusively — so it needs no
/// atomics. Allocated once at load and never grown.
pub(crate) struct HeldHostWrites {
    writes: Box<[HostParameterUpdate]>,
    origins: Box<[HostParameterOrigin]>,
    /// Whether each of `writes` comes from a failed call.
    from_failed_call: Box<[bool]>,
    count: usize,
    /// Whether the last block's `process` call succeeded. A block the plugin
    /// is not handed, and an idle flush, leave it as it was.
    last_call_succeeded: bool,
    /// Values the plugin never took and never will.
    pub(crate) dropped: u32,
    pub(crate) dropped_reported: bool,
}

impl HeldHostWrites {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            writes: vec![HostParameterUpdate::default(); capacity].into_boxed_slice(),
            origins: vec![HostParameterOrigin::Live; capacity].into_boxed_slice(),
            from_failed_call: vec![false; capacity].into_boxed_slice(),
            count: 0,
            last_call_succeeded: true,
            dropped: 0,
            dropped_reported: false,
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.count == 0
    }

    pub(crate) fn len(&self) -> usize {
        self.count
    }

    /// The writes waiting, oldest held first.
    pub(crate) fn waiting(&self) -> &[HostParameterUpdate] {
        &self.writes[..self.count]
    }

    /// Note how a block's `process` call went. **RT-safe.**
    pub(crate) fn finish_call(&mut self, succeeded: bool) {
        self.last_call_succeeded = succeeded;
    }

    /// Hold one value, replacing the one already held for its parameter.
    /// `false`, and counted, when there is no room. **RT-safe.**
    pub(crate) fn hold(&mut self, param_id: u32, value: f64, from_failed_call: bool) -> bool {
        self.hold_with_origin(param_id, value, from_failed_call, HostParameterOrigin::Live)
    }

    pub(crate) fn hold_with_origin(
        &mut self,
        param_id: u32,
        value: f64,
        from_failed_call: bool,
        origin: HostParameterOrigin,
    ) -> bool {
        let held = &self.writes[..self.count];
        let index = match held.iter().position(|write| write.param_id == param_id) {
            Some(index) => index,
            None if self.count == self.writes.len() => {
                self.dropped = self.dropped.saturating_add(1);
                return false;
            }
            None => {
                self.count += 1;
                self.count - 1
            }
        };
        self.writes[index] = HostParameterUpdate {
            param_id,
            value,
            sample_offset: 0,
        };
        self.from_failed_call[index] = from_failed_call;
        self.origins[index] = origin;
        true
    }

    /// Offer `take` every write a block may carry now, oldest first, with
    /// whether it comes from a failed call, and let go of each it accepts.
    /// **RT-safe.**
    pub(crate) fn release(&mut self, mut take: impl FnMut(&HostParameterUpdate, bool) -> bool) {
        self.release_with_origins(|write, failed, _| take(write, failed));
    }

    pub(crate) fn release_with_origins(
        &mut self,
        mut take: impl FnMut(&HostParameterUpdate, bool, HostParameterOrigin) -> bool,
    ) {
        let succeeded = self.last_call_succeeded;
        self.retain(|_, write, from_failed_call, origin| {
            (from_failed_call && !succeeded) || !take(write, from_failed_call, origin)
        });
    }

    /// Let go of every held write for a parameter `block_writes` writes at the
    /// block's head: that newer value would replace it before any sample used
    /// it. A block write later in the block leaves the held value standing for
    /// the samples before it.
    pub(crate) fn discard_superseded(&mut self, block_writes: &[HostParameterUpdate]) {
        self.retain(|_, held, _, _| {
            !block_writes
                .iter()
                .any(|update| update.param_id == held.param_id && update.sample_offset == 0)
        });
    }

    /// Let go of every held write for a parameter `block_writes` writes at any
    /// offset. Called after [`Self::release`], so what remains is not in the
    /// block: the block's own write of its parameter is newer, and delivering
    /// the held one at a later block's head would revert it.
    pub(crate) fn discard_overridden_by_block(&mut self, block_writes: &[HostParameterUpdate]) {
        self.retain(|_, held, _, _| {
            !block_writes
                .iter()
                .any(|update| update.param_id == held.param_id)
        });
    }

    /// Let go of the writes `marks` names, one bit per index of
    /// [`Self::waiting`].
    pub(crate) fn discard_marked(&mut self, marks: u64) {
        self.retain(|index, _, _, _| marks & (1 << index) == 0);
    }

    /// Let go of the write held for `param_id`.
    pub(crate) fn discard(&mut self, param_id: u32) {
        self.retain(|_, held, _, _| held.param_id != param_id);
    }

    pub(crate) fn discard_scheduled(&mut self, param_id: u32) {
        self.retain(|_, held, _, origin| {
            held.param_id != param_id || origin != HostParameterOrigin::Scheduled
        });
    }

    pub(crate) fn clear(&mut self) {
        self.count = 0;
    }

    /// Keep the writes `keep` answers `true` for, closing the gaps.
    fn retain(
        &mut self,
        mut keep: impl FnMut(usize, &HostParameterUpdate, bool, HostParameterOrigin) -> bool,
    ) {
        let mut kept = 0;
        for index in 0..self.count {
            let write = self.writes[index];
            let from_failed_call = self.from_failed_call[index];
            if keep(index, &write, from_failed_call, self.origins[index]) {
                self.writes[kept] = write;
                self.from_failed_call[kept] = from_failed_call;
                self.origins[kept] = self.origins[index];
                kept += 1;
            }
        }
        self.count = kept;
    }
}
