//! Control-side snapshots and channels the scheduler publishes at callback boundaries.

use crate::timeline::ClapAuxReturnReadiness;
use crate::timeline::MAX_TIMELINE_TRACKS;
use crate::transport_map::AuthoredLoopBounds;
use crate::transport_map::LoopRegion;
use triple_buffer::Input;
use triple_buffer::Output;

/// The audio thread's progress echo, for the control-side queue ledger
/// (`GraphRegistry` in `sourdaw-native`): how far the engine has provably
/// consumed what control pushed.
///
/// The fields are written together at the end of one callback, after
/// `update_graph` and every `process_block` of that callback, so one snapshot
/// is coherent by construction and carries this happens-before guarantee:
/// **every write from a fenced batch numbered at or below `batches_applied`,
/// stamped strictly before `playhead_frame`, has left its fixed engine queue
/// by the time the snapshot is read.** An automation write leaves
/// `RampedParam`'s pending queue when the block walk reaches its start frame
/// (`RampedParam::value_at`), and a device-parameter write leaves
/// `DeviceParamQueue` when `apply_due_device_params` reaches its stamp — both
/// strictly before the published playhead, whether or not the transport is
/// rolling, because parameters advance on every rendered block. The echo may
/// lag (it is read between callbacks), so a consumer may under-release —
/// never over-release.
///
/// A loop region breaks the playhead's monotonicity, and with it that
/// guarantee's reach: the playhead is pinned below the region's end forever, so
/// a stamp the engine consumed on every pass would never be provably consumed
/// once. [`Self::loop_wraps`] and [`Self::last_wrap_frame`] carry the seam the
/// playhead alone cannot state, and they are on *this* snapshot rather than
/// read from the cursor's channel because the ledger's proof compares them
/// against `batches_applied`: two channels read at two moments would be two
/// engines as far as the proof is concerned.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct GraphProgressSnapshot {
    /// Fenced batches ([`GraphCommand::BeginBatch`]) applied whole, in order.
    /// Loose commands do not count: only a fence marks a control-side unit
    /// the ledger numbers.
    pub batches_applied: u64,
    /// The absolute frame the last rendered block ended on while playing, or
    /// stood on while stopped.
    pub playhead_frame: u64,
    /// Loop seams closed since the engine started, monotonic — the same count
    /// [`TransportPositionSnapshot::loop_wraps`] reports, echoed here beside
    /// the batch horizon it has to be compared against.
    pub loop_wraps: u64,
    /// The frame the block walk had reached when the seam numbered
    /// `loop_wraps` closed, so **every queued write stamped strictly below it
    /// was consumed by the pass that seam ended** — the wrap's mirror of
    /// `playhead_frame`. Zero until the first seam.
    pub last_wrap_frame: u64,
}

pub struct GraphProgressReader {
    output: Output<GraphProgressSnapshot>,
}

impl GraphProgressReader {
    pub fn snapshot(&mut self) -> GraphProgressSnapshot {
        *self.output.read()
    }
}

pub(crate) fn graph_progress_channel() -> (Input<GraphProgressSnapshot>, GraphProgressReader) {
    let (input, output) = triple_buffer::triple_buffer(&GraphProgressSnapshot::default());
    (input, GraphProgressReader { output })
}

/// Where the engine's transport stands, for the UI that draws a playhead.
///
/// Deliberately not [`GraphProgressSnapshot`]. That snapshot is the queue
/// ledger's release evidence and its `playhead_frame` carries a
/// happens-before guarantee the ledger reasons about; a second consumer
/// reading it for a different question would tie the ledger's contract to the
/// cursor's. This channel answers only "where is the transport", and it is
/// free to say so in whatever terms the cursor needs.
///
/// `loop_wraps` counts the seams the engine closed itself, so a cursor can tell
/// a position that went backwards on purpose from one that jumped: a wrap and
/// an ordinary locate look identical in the frame number alone. The ledger asks
/// the same question of its own snapshot ([`GraphProgressSnapshot::loop_wraps`])
/// rather than of this one, for the reason stated there.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TransportPositionSnapshot {
    pub playing: bool,
    /// The absolute frame the last rendered span ended on, after any loop
    /// wrap that span closed.
    pub playhead_frame: u64,
    pub loop_region: LoopRegion,
    pub authored_loop: Option<AuthoredLoopBounds>,
    /// Loop seams closed since the engine started, monotonic.
    pub loop_wraps: u64,
    /// Fenced batches applied whole, in order — the same count
    /// [`GraphProgressSnapshot::batches_applied`] reports, carried here so a
    /// reader can date **this** position against a command it sent.
    ///
    /// It rides on this channel rather than being read beside it because the
    /// two channels are published one after the other, at the end of every
    /// callback: a reader whose two reads straddle those writes pairs one
    /// callback's count with the previous callback's playhead, and a count that
    /// leads its position asserts a happens-before that has not happened. One
    /// publish is the only thing that makes the pairing true, whatever order a
    /// reader takes its reads in.
    pub batches_applied: u64,
    pub clap_aux_return_readiness: [Option<(usize, ClapAuxReturnReadiness)>; 2],
    /// The tempo in force at the playhead — the tempo map's answer while a map
    /// is installed, the flat scalar otherwise.
    pub tempo: f64,
    pub time_sig_num: u16,
    pub time_sig_denom: u16,
    /// Callback-owned presentation date paired with these exact counters.
    /// Offline/same-thread drivers have no device presentation clock.
    pub capture_clock: Option<crate::CaptureClockSnapshot>,
}

pub struct TransportPositionReader {
    output: Output<TransportPositionSnapshot>,
}

impl TransportPositionReader {
    pub fn snapshot(&mut self) -> TransportPositionSnapshot {
        *self.output.read()
    }
}

pub(crate) fn transport_position_channel(
) -> (Input<TransportPositionSnapshot>, TransportPositionReader) {
    let (input, output) = triple_buffer::triple_buffer(&TransportPositionSnapshot::default());
    (input, TransportPositionReader { output })
}

/// What the engine's master output, and every timeline track's own strip,
/// measured, for a meter drawn from either.
///
/// Its own channel rather than a field on [`TransportPositionSnapshot`]: that
/// one answers "where is the transport", and the batch count riding on it is
/// paired with the playhead beside it on purpose. A level is not part of that
/// pairing — nothing dates a meter reading against a command — so carrying it
/// there would widen a contract to hold a number that makes no claim under it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MeterSnapshot {
    /// The loudest sample the device was handed, linear and non-negative,
    /// held for [`AudioScheduler::publish_meters`]'s hold window so a UI-rate
    /// poll landing between callbacks cannot under-read a transient.
    ///
    /// It measures what reached the device, not what the graph rendered: a
    /// shadowed monitor writes zeros, and a meter that reported the silenced
    /// render would show a level nobody can hear.
    pub master_peak: f32,
    /// How many of `strips` are live. See [`Self::strips`].
    pub(in crate::scheduler) strip_count: usize,
    pub(in crate::scheduler) strips: [StripPeak; MAX_TIMELINE_TRACKS],
}

/// One timeline track's own strip peak, keyed by the track's id.
///
/// Each entry is one timeline track's own output — the pair the track hands
/// to its route after its fader, pan, mute and output delay, so it measures
/// what the track contributes to whatever it feeds — held for the same
/// window as the master. It measures the render, not the device, so a
/// shadowed monitor still reports the strips' levels while `master_peak`
/// reads zero; the control side decides whether a shadowed session's strips
/// are shown.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct StripPeak {
    pub track_id: usize,
    pub peak: f32,
}

impl MeterSnapshot {
    /// The strips this snapshot carries, in the tracks' registration order.
    /// That order carries no meaning of its own — look up a strip by its
    /// `track_id`.
    pub fn strips(&self) -> &[StripPeak] {
        &self.strips[..self.strip_count]
    }
}

impl Default for MeterSnapshot {
    fn default() -> Self {
        Self {
            master_peak: 0.0,
            strip_count: 0,
            strips: [StripPeak::default(); MAX_TIMELINE_TRACKS],
        }
    }
}

pub struct MeterReader {
    output: Output<MeterSnapshot>,
}

impl MeterReader {
    pub fn snapshot(&mut self) -> MeterSnapshot {
        *self.output.read()
    }
}

pub(crate) fn meter_channel() -> (Input<MeterSnapshot>, MeterReader) {
    let (input, output) = triple_buffer::triple_buffer(&MeterSnapshot::default());
    (input, MeterReader { output })
}

/// How many times a second the held peak may fall on its own — 50, so a
/// transient stands for ~20 ms. Fast enough that a meter still reads as a
/// meter, slow enough that a 60 Hz poll landing between callbacks sees the
/// peak that happened rather than the block that followed it.
pub(crate) const PEAK_HOLD_RELEASES_PER_SECOND: f32 = 50.0;
