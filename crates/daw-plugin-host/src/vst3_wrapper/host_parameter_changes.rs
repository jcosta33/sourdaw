//! Host-owned COM parameter lists and their RT-safe queue storage.

use super::*;

// ---------------------------------------------------------------------------
// RT-side host objects
// ---------------------------------------------------------------------------

/// The most points one parameter's queue holds in one block. The value is
/// `MAX_PARAMETER_QUEUES + 1 + MAX_MIDI_EVENTS_PER_BLOCK`: 64, one point per
/// slot of the queue table, plus one, plus a whole block of MIDI. The first
/// part must stay at least `sourdaw-native`'s `PENDING_PARAMETER_CAPACITY`
/// (64) plus one editor gesture, so no point of one parameter's ramp the engine
/// admitted is cut here. No cross-crate check ties the two; they are kept equal
/// by hand. The block of MIDI is room for a controller the plugin maps onto
/// the same parameter (`IMidiMapping`): every channel message the block
/// carried is a point at its own sample, so a whole block of one controller
/// keeps every step beside that ramp.
///
/// The bound on distinct parameters is different: gestures and host writes
/// share the `MAX_PARAMETER_QUEUES` queue table, so a write to a parameter past
/// it waits for the next block.
///
/// A queue at its bound never refuses: a further point replaces the last, so the
/// queue still ends on the newest value. That is the law for host staging and
/// for a plugin's output list alike, and `addPoint` answers `kResultOk` because
/// the value was recorded as the one the parameter ends the block on; only the
/// plugin's intermediate points are lost, and a block's final value is what
/// `settled` and the echo check read.
pub(super) const MAX_QUEUE_POINTS: usize = MAX_PARAMETER_QUEUES + 1 + MAX_MIDI_EVENTS_PER_BLOCK;

/// One parameter's points for the coming block, each at the sample offset it
/// applies at, in non-decreasing offset.
///
/// Automation hands one parameter several points inside one block, and VST3
/// carries a sample offset on every point precisely so a host need not split
/// its process call to deliver them. A point staged at an offset the queue
/// already holds replaces that point's value: two values for one sample are one
/// value, the later.
///
/// The points are a fixed array allocated with the queue at activation; staging
/// writes into it in place and never grows it.
pub(super) struct HostParamValueQueue {
    param_id: Cell<ParamID>,
    points: [Cell<(int32, ParamValue)>; MAX_QUEUE_POINTS],
    count: Cell<usize>,
    replay_target: Cell<Option<(ParamID, f32)>>,
    replay_ambiguous: Cell<bool>,
}

impl Default for HostParamValueQueue {
    fn default() -> Self {
        Self {
            param_id: Cell::new(0),
            points: std::array::from_fn(|_| Cell::new((0, 0.0))),
            count: Cell::new(0),
            replay_target: Cell::new(None),
            replay_ambiguous: Cell::new(false),
        }
    }
}

impl HostParamValueQueue {
    /// Insert a point at its sorted position by offset, as Steinberg's own
    /// queue does, or replace the value of the point already at that offset. A
    /// full queue keeps its bound and still ends on the newest value: the point
    /// replaces the last one, at the later of the two offsets so the points
    /// stay in non-decreasing offset. Returns the index the point landed at.
    /// RT-safe.
    fn push(&self, sample_offset: int32, value: ParamValue) -> usize {
        let count = self.count.get();
        if count == MAX_QUEUE_POINTS {
            let last = MAX_QUEUE_POINTS - 1;
            let held_offset = self.points[last].get().0;
            self.points[last].set((sample_offset.max(held_offset), value));
            return last;
        }
        let position = (0..count)
            .find(|&index| self.points[index].get().0 >= sample_offset)
            .unwrap_or(count);
        if position < count && self.points[position].get().0 == sample_offset {
            self.points[position].set((sample_offset, value));
            return position;
        }
        for index in (position..count).rev() {
            self.points[index + 1].set(self.points[index].get());
        }
        self.points[position].set((sample_offset, value));
        self.count.set(count + 1);
        position
    }

    fn points(&self) -> impl Iterator<Item = (int32, ParamValue)> + '_ {
        self.points[..self.count.get()].iter().map(Cell::get)
    }

    /// The value the parameter ends the block on.
    pub(super) fn last_value(&self) -> Option<ParamValue> {
        self.points().last().map(|(_, value)| value)
    }
}

impl Class for HostParamValueQueue {
    type Interfaces = (IParamValueQueue,);
}

impl IParamValueQueueTrait for HostParamValueQueue {
    unsafe fn getParameterId(&self) -> ParamID {
        self.param_id.get()
    }

    unsafe fn getPointCount(&self) -> int32 {
        self.count.get() as int32
    }

    unsafe fn getPoint(
        &self,
        index: int32,
        sample_offset: *mut int32,
        value: *mut ParamValue,
    ) -> int32 {
        let Ok(index) = usize::try_from(index) else {
            return kInvalidArgument;
        };
        if index >= self.count.get() || sample_offset.is_null() || value.is_null() {
            return kInvalidArgument;
        }
        let (point_offset, point_value) = self.points[index].get();
        // SAFETY: non-null (checked above); `IParamValueQueue::getPoint` gives
        // the plugin's own writable out-parameter, live for this call.
        unsafe { *sample_offset = point_offset };
        // SAFETY: non-null (checked above); the plugin's own out-parameter.
        unsafe { *value = point_value };
        kResultOk
    }

    unsafe fn addPoint(&self, sample_offset: int32, value: ParamValue, index: *mut int32) -> int32 {
        if let Some((target, expected)) = self.replay_target.get() {
            if self.param_id.get() == target
                && (!value.is_finite() || !(0.0..=1.0).contains(&value) || value as f32 != expected)
            {
                self.replay_ambiguous.set(true);
            }
        }
        let position = self.push(sample_offset, value);
        if !index.is_null() {
            // SAFETY: non-null (checked above); `addPoint`'s `index` is the
            // plugin's own writable out-parameter, live for this call.
            unsafe { *index = position as int32 };
        }
        kResultOk
    }
}

/// The `inputParameterChanges` list one block hands the plugin.
///
/// The queues are allocated once and reused: `reset` marks them free without
/// dropping anything, so filling this from the audio thread costs no allocation.
pub(super) struct HostParameterChanges {
    pub(super) queues: Vec<ComWrapper<HostParamValueQueue>>,
    used: Cell<usize>,
    /// Queues the plugin asked for through `addParameterData` since the last
    /// reset and was refused because every one was taken.
    pub(super) refused: Cell<u32>,
    replay_armed: Cell<bool>,
}

impl HostParameterChanges {
    pub(super) fn new() -> Self {
        Self {
            queues: (0..MAX_PARAMETER_QUEUES)
                .map(|_| ComWrapper::new(HostParamValueQueue::default()))
                .collect(),
            used: Cell::new(0),
            refused: Cell::new(0),
            replay_armed: Cell::new(false),
        }
    }

    /// Release every queue for reuse. RT-safe.
    pub(super) fn reset(&self) {
        if self.replay_armed.replace(false) {
            for queue in &self.queues {
                queue.replay_target.set(None);
                queue.replay_ambiguous.set(false);
            }
        }
        self.used.set(0);
        self.refused.set(0);
    }

    pub(super) fn arm_replay_output(&self, param_id: ParamID, value: ParamValue) {
        for queue in &self.queues {
            queue.replay_target.set(Some((param_id, value as f32)));
            queue.replay_ambiguous.set(false);
        }
        self.replay_armed.set(true);
    }

    /// Stage one point of a parameter for the coming block, after any already
    /// staged for it — or over the last one, at its own offset. RT-safe;
    /// a full queue ends on the newest value (see `MAX_QUEUE_POINTS`). A
    /// parameter past `MAX_PARAMETER_QUEUES` is not staged, rather than the
    /// table grown on the audio thread, and `false` tells the caller so.
    pub(super) fn stage(&self, param_id: ParamID, sample_offset: u32, value: ParamValue) -> bool {
        let Some(position) = self.queue_index_for(param_id) else {
            return false;
        };
        let offset = int32::try_from(sample_offset).unwrap_or(int32::MAX);
        self.queues[position].push(offset, value);
        true
    }

    /// The queue already holding this parameter, or a freshly claimed one.
    /// `None` once every queue is spoken for.
    fn queue_index_for(&self, param_id: ParamID) -> Option<usize> {
        let used = self.used.get();
        if let Some(position) = self.queues[..used]
            .iter()
            .position(|queue| queue.param_id.get() == param_id)
        {
            return Some(position);
        }
        if used == self.queues.len() {
            return None;
        }
        let queue = &self.queues[used];
        queue.param_id.set(param_id);
        // A queue claimed by the plugin through `addParameterData` holds no
        // value until it adds a point; one the host stages is filled at once.
        queue.count.set(0);
        self.used.set(used + 1);
        Some(used)
    }

    pub(super) fn is_empty(&self) -> bool {
        self.used.get() == 0
    }

    pub(super) fn contains_parameter(&self, param_id: ParamID) -> bool {
        self.queues[..self.used.get()]
            .iter()
            .any(|queue| queue.param_id.get() == param_id)
    }

    pub(super) fn replay_output_compatible(
        &self,
        param_id: ParamID,
        value: ParamValue,
        read_only: &[ParamID],
    ) -> bool {
        if self.refused.get() != 0 {
            return false;
        }
        for queue in &self.queues[..self.used.get()] {
            if queue.count.get() == 0 || queue.count.get() == MAX_QUEUE_POINTS {
                return false;
            }
            let id = queue.param_id.get();
            if id != param_id && read_only.binary_search(&id).is_err() {
                return false;
            }
            if id == param_id {
                if queue.replay_ambiguous.get() {
                    return false;
                }
                let (_, reported) = queue.points[queue.count.get() - 1].get();
                if !reported.is_finite()
                    || !(0.0..=1.0).contains(&reported)
                    || reported as f32 != value as f32
                {
                    return false;
                }
            } else {
                // Ordinary forwarding consumes only the final readonly point.
                let (_, reported) = queue.points[queue.count.get() - 1].get();
                if !reported.is_finite() || !(0.0..=1.0).contains(&reported) {
                    return false;
                }
            }
        }
        true
    }

    /// The value each parameter in the list ends the block on, as
    /// `(parameter, value)`: what the plugin reported in an output list, read
    /// as the state it left the parameter in. A queue the plugin claimed and
    /// never added a point to holds none.
    pub(super) fn settled(&self) -> impl Iterator<Item = (ParamID, ParamValue)> + '_ {
        self.queues[..self.used.get()]
            .iter()
            .filter_map(|queue| Some((queue.param_id.get(), queue.last_value()?)))
    }

    /// Whether the value the list ends `param_id` on is `value`, at single
    /// precision. RT-safe: a scan of the staged queues' last points.
    ///
    /// A processor that holds its parameters as `f32` — most do — echoes a
    /// host write rounded to that precision, and the echo is still the host's
    /// value, not a move of the plugin's own. What the processor reports is the
    /// state it settled in, so only the value the host's points end on can be
    /// repeated back: an earlier point of a ramp equal to the report is a
    /// coincidence, and the report may be the plugin clamping the later ones.
    pub(super) fn carries(&self, param_id: ParamID, value: ParamValue) -> bool {
        self.queues[..self.used.get()]
            .iter()
            .filter(|queue| queue.param_id.get() == param_id)
            .filter_map(|queue| queue.last_value())
            .any(|staged_value| staged_value as f32 == value as f32)
    }
}

impl Class for HostParameterChanges {
    type Interfaces = (IParameterChanges,);
}

impl IParameterChangesTrait for HostParameterChanges {
    unsafe fn getParameterCount(&self) -> int32 {
        self.used.get() as int32
    }

    unsafe fn getParameterData(&self, index: int32) -> *mut IParamValueQueue {
        if index < 0 || index as usize >= self.used.get() {
            return ptr::null_mut();
        }
        borrowed_ptr(&self.queues[index as usize])
    }

    unsafe fn addParameterData(
        &self,
        id: *const ParamID,
        index: *mut int32,
    ) -> *mut IParamValueQueue {
        if id.is_null() {
            return ptr::null_mut();
        }
        // SAFETY: non-null (checked above); `addParameterData`'s `id` points at
        // the plugin's `ParamID`, live for this call.
        let Some(position) = self.queue_index_for(unsafe { *id }) else {
            self.refused.set(self.refused.get().saturating_add(1));
            return ptr::null_mut();
        };
        if !index.is_null() {
            // SAFETY: non-null (checked above); the plugin's own writable
            // out-parameter, live for this call.
            unsafe { *index = position as int32 };
        }
        borrowed_ptr(&self.queues[position])
    }
}

/// Borrow the interface pointer of a host object without touching its refcount.
///
/// Every pointer this host puts inside `ProcessData` is borrowed for the length
/// of one `process` call and never retained by the plugin, so handing out an
/// owning pointer would leak a reference per block.
pub(super) fn borrowed_ptr<C, I>(wrapper: &ComWrapper<C>) -> *mut I
where
    C: Class,
    I: Interface,
{
    wrapper
        .as_com_ref::<I>()
        .map_or(ptr::null_mut(), |reference| reference.as_ptr())
}
