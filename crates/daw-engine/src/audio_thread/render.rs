use super::capture::{take_capture_feed, CaptureFeedReceiver};
use super::{CaptureFeed, MAX_CALLBACK_FRAMES};
use crate::capture_clock::CaptureClock;
use crate::device::OutputTiming;
use crate::float_mode::FlushDenormals;
use crate::plugin_slot::CaptureInputBlock;
use crate::scheduler::AudioScheduler;
use crate::timeline::MonitorInput;
use rtrb::Producer;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;

/// Write the engine's internal stereo pair (`left`/`right`, always rendered
/// by `AudioScheduler::process_block`) into a device-interleaved output
/// chunk, adapting to whatever channel count the device actually exposes.
///
/// No shipping DAW refuses to open on a non-stereo device: Reaper lets the
/// output channel range be set to whatever the device exposes, and Logic
/// Pro takes the Core Audio default and routes to any available channel,
/// including a mono target. A mono device downmixes as the average of both
/// channels (the conventional stereo-to-mono fold); a device reporting more
/// than two channels gets the stereo pair on channels 0/1 with the rest
/// left silent, rather than the caller being refused a stream outright.
#[inline]
pub(super) fn write_interleaved(
    chunk: &mut [f32],
    left: &[f32],
    right: &[f32],
    channels: usize,
    frames: usize,
) {
    if channels == 1 {
        for (i, sample) in chunk.iter_mut().enumerate() {
            if i < frames {
                *sample = (left[i] + right[i]) * 0.5;
            }
        }
        return;
    }

    for (i, frame) in chunk.chunks_exact_mut(channels).enumerate() {
        if i < frames {
            frame[0] = left[i];
            frame[1] = right[i];
            for sample in frame.iter_mut().skip(2) {
                *sample = 0.0;
            }
        }
    }
}

/// The render callback's state and body, as a value the device seam wraps.
///
/// Named rather than written inline as a closure because it is the only place
/// the engine's audio becomes the device's — the monitor gate included — and a
/// boundary that exists in exactly one place has to be drivable without a
/// device to be provable at all. The callback the backend carries is
/// [`Self::render`] and nothing else, so a test driving this drives the
/// production path: same command drain, same timeline render, same device
/// write.
///
/// Runs on the audio thread: no heap allocation, no locks, no IPC — scratch is
/// fixed-size and owned here, and every channel it publishes into is
/// wait-free.
pub(crate) struct DeviceRenderer {
    pub(super) scheduler: AudioScheduler,
    pub(super) capture_clock: CaptureClock,
    pub(super) sample_rate: f64,
    pub(super) left_scratch: Box<[f32; MAX_CALLBACK_FRAMES]>,
    pub(super) right_scratch: Box<[f32; MAX_CALLBACK_FRAMES]>,
    /// The ownership handoff the capture side publishes its latest feed through. The
    /// renderer is already inside the output stream by then, so this is the
    /// only route to it that takes no lock.
    pub(super) capture_rx: CaptureFeedReceiver,
    pub(super) capture_feed: Option<CaptureFeed>,
    pub(super) retired_capture_tx: Option<Producer<CaptureFeed>>,
    /// Optional non-shadowed master PCM taps after the master insert chain and
    /// fader, feeding display analysis on the control side. Two mono rings so
    /// planar channels never interleave in the callback; neither is pushed
    /// unless both have room for the whole chunk.
    pub(super) master_pcm_left_tx: Option<Producer<f32>>,
    pub(super) master_pcm_right_tx: Option<Producer<f32>>,
    /// Capture frames this renderer has delivered, counted whether or not the
    /// ring served them. It is the monotonic timeline a consumer places a
    /// block on, and it belongs to the renderer because nothing else sees
    /// every chunk.
    pub(super) capture_position_frames: u64,
    /// Advanced on every call to [`Self::render`]. The liveness thread polls
    /// this to decide [`RenderLiveness::rendering`] — see that type's doc for
    /// why the callback itself, not the error kind, is what has to answer
    /// whether the stream is still calling back.
    pub(super) callbacks_rendered: Arc<AtomicU64>,
    /// The slot [`Self::render`] publishes this callback's frame count into.
    /// See [`new_output_buffer_frames_slot`].
    pub(super) output_buffer_frames: Arc<AtomicUsize>,
    /// The slot [`Self::render`] publishes the backend's whole output-path
    /// figure into, once two consecutive callbacks agree. See
    /// [`new_output_path_frames_slot`].
    pub(super) output_path_frames: Arc<AtomicUsize>,
    /// The output-path figure the previous callback reported, kept to detect
    /// two consecutive callbacks agreeing before `output_path_frames` above
    /// is published. Never published itself: a UI poll reads the atomic
    /// slot, never this.
    pub(super) last_output_path_frames: usize,
}

impl DeviceRenderer {
    pub(crate) fn new(
        scheduler: AudioScheduler,
        capture_rx: CaptureFeedReceiver,
        callbacks_rendered: Arc<AtomicU64>,
        output_buffer_frames: Arc<AtomicUsize>,
        output_path_frames: Arc<AtomicUsize>,
        capture_clock: CaptureClock,
        sample_rate: f32,
    ) -> Self {
        Self {
            scheduler,
            capture_clock,
            sample_rate: f64::from(sample_rate),
            left_scratch: Box::new([0.0f32; MAX_CALLBACK_FRAMES]),
            right_scratch: Box::new([0.0f32; MAX_CALLBACK_FRAMES]),
            capture_rx,
            capture_feed: None,
            retired_capture_tx: None,
            master_pcm_left_tx: None,
            master_pcm_right_tx: None,
            capture_position_frames: 0,
            callbacks_rendered,
            output_buffer_frames,
            output_path_frames,
            last_output_path_frames: 0,
        }
    }

    /// Replace a feed only after reserving room to retire its boxed buffers.
    /// If the reclaimer is behind, leave both feeds in their existing owners.
    #[inline]
    pub(super) fn adopt_capture_feed(&mut self) {
        if !self.capture_rx.updated() {
            return;
        }
        if self.capture_feed.is_some() {
            let Some(retired) = self.retired_capture_tx.as_mut() else {
                return;
            };
            if retired.slots() == 0 {
                return;
            }
            if let Some(old) = self.capture_feed.take() {
                if let Err(rtrb::PushError::Full(old)) = retired.push(old) {
                    self.capture_feed = Some(old);
                    return;
                }
            }
        }
        if let Some(feed) = take_capture_feed(&mut self.capture_rx) {
            self.capture_feed = Some(feed);
        }
    }

    /// Deliver one chunk of captured input to the scheduler's input bus.
    ///
    /// Without a feed nothing is delivered at all. An engine with no input
    /// device has no take to gap, and delivering silence would tell a recorder
    /// the microphone dropped out.
    #[inline]
    pub(super) fn deliver_capture(&mut self, frames: usize) -> bool {
        let Some(feed) = self.capture_feed.as_mut() else {
            return false;
        };

        if feed
            .active
            .as_ref()
            .is_some_and(|active| !active.load(Ordering::Acquire))
            || feed
                .revoked
                .as_ref()
                .is_some_and(|revoked| revoked.load(Ordering::Acquire))
        {
            return false;
        }
        let served = feed.serve(frames);
        let position_frames = self.capture_position_frames;
        self.capture_position_frames = position_frames.wrapping_add(frames as u64);
        if served {
            if let Some(period) = &feed.period {
                period.first_served(position_frames, frames);
            }
        }
        self.scheduler.deliver_capture(CaptureInputBlock {
            left: &feed.left[..frames],
            right: &feed.right[..frames],
            frames,
            served,
            latency_frames: feed.reader.latency_frames(),
            position_frames,
        });
        feed.serve_monitor(frames)
    }

    /// Fill one device buffer: interleaved f32, a whole number of frames.
    ///
    /// `channels` arrives per call because a Windows device-invalidation
    /// recovery may resume this same callback on an endpoint with a different
    /// channel layout; the cpal backends pass a constant. `output_path_frames`
    /// is the backend's own figure for this callback — see [`RenderFn`] — and
    /// is never decided once: a default-output reroute cpal refreshes mid
    /// stream lands on the very next callback that carries it.
    #[cfg(any(test, feature = "command-capture-fixture"))]
    pub(super) fn render(&mut self, data: &mut [f32], channels: usize, output_path_frames: usize) {
        self.render_with_timing(
            data,
            channels,
            OutputTiming {
                output_path_frames,
                presentation_end: None,
            },
        );
    }

    pub(crate) fn render_with_timing(
        &mut self,
        data: &mut [f32],
        channels: usize,
        timing: OutputTiming,
    ) {
        // Held for the whole callback: every device the graph reaches runs
        // with denormals flushed, and the thread gets its own mode back after.
        let _flush_denormals = FlushDenormals::engage();
        let output_path_frames = timing.output_path_frames;
        // One lock-free atomic increment, no allocation, no lock: this is the
        // one witness the liveness thread trusts to say the stream is still
        // calling back. Counted before the channel guard below — a
        // zero-channel callback is still a callback.
        self.callbacks_rendered.fetch_add(1, Ordering::Relaxed);

        if channels == 0 {
            return;
        }

        // 1. Process pending commands lock-free
        self.scheduler.update_graph();
        self.adopt_capture_feed();

        // The monitor gate, read once for this callback after the drain that
        // can set it, so a session's shadow lands on the same block boundary
        // as the topology it travelled with. A plain field read on a scheduler
        // this callback already owns: no atomic, no lock, no allocation.
        let shadowed = self.scheduler.monitor_shadowed();

        // The whole period this callback covers, taken before the chunk loop
        // splits it: the meter's hold window is measured in frames the device
        // consumed, not in the chunks the loop happened to render them in.
        let callback_frames = data.len() / channels;

        // Published only on change: one `load` every callback, and a `store`
        // only on the callback that actually moves the reading — a period
        // negotiation or a device-invalidation recovery, never every block.
        if self.output_buffer_frames.load(Ordering::Relaxed) != callback_frames {
            self.output_buffer_frames
                .store(callback_frames, Ordering::Relaxed);
        }

        // The backend's whole output-path figure, published only once two
        // consecutive callbacks agree on the same reading. cpal's
        // `monotonic_output_callback` clamps the playback timestamp this is
        // derived from so it never regresses, so after a reroute to a
        // lower-latency device the figure decays one period per callback
        // rather than switching straight to the new value — publishing an
        // unsettled reading would surface that decay to a poll. The control
        // side subtracts the buffer figure to describe what the device adds
        // beyond it.
        let settled = output_path_frames == self.last_output_path_frames;
        self.last_output_path_frames = output_path_frames;
        if settled && self.output_path_frames.load(Ordering::Relaxed) != output_path_frames {
            self.output_path_frames
                .store(output_path_frames, Ordering::Relaxed);
        }

        // What the device is actually handed this callback. A shadowed block
        // writes zeros and so contributes nothing, which is what keeps the
        // meter a statement about the output rather than about the render.
        let mut callback_peak = 0.0f32;

        // 2. Process the native effects chain (for standalone native rendering).
        // Scratch is fixed-size and owned here, so no heap allocation occurs
        // per buffer.
        for chunk in data.chunks_mut(MAX_CALLBACK_FRAMES * channels) {
            let frames = chunk.len() / channels;

            // Captured input is delivered per chunk, ahead of the block that
            // chunk renders, so a consumer's input and the graph's output
            // advance on the same boundaries. It runs whether or not the
            // monitor is shadowed: a shadowed session still records.
            let served = self.deliver_capture(frames);
            let monitor = self
                .capture_feed
                .as_ref()
                .filter(|_| served)
                .map(|feed| MonitorInput {
                    left: &feed.left[..frames],
                    right: &feed.right[..frames],
                });

            let left = &mut self.left_scratch[..frames];
            let right = &mut self.right_scratch[..frames];
            left.fill(0.0);
            right.fill(0.0);

            // The timeline renders here, into scratch the
            // callback owns: clips, track device chains, sends,
            // buses and the master sum, then the master insert
            // chain and the master fader. An engine with no
            // tracks renders silence, exactly as before the
            // timeline existed. process_block always renders a
            // stereo pair regardless of the device's channel
            // layout.
            //
            // It runs whether or not the monitor is shadowed: the gate
            // silences the output, never the clock, so the playhead advances
            // and a loop seam closes on its own sample either way.
            self.scheduler
                .process_block_with_monitor(left, right, frames, monitor);

            if shadowed {
                // True zeros rather than a small gain, so "silent" is a thing
                // a leak test can assert exactly and no residue can hide
                // under a threshold.
                chunk.fill(0.0);
                continue;
            }

            // Display-only master tap, after the master insert chain and fader
            // and past the monitor shadow gate above so it matches what the
            // device is actually handed. Lock-free and non-allocating; when
            // either ring is full the whole chunk is skipped on both so L/R
            // never skew against each other.
            if let (Some(left_tx), Some(right_tx)) = (
                self.master_pcm_left_tx.as_mut(),
                self.master_pcm_right_tx.as_mut(),
            ) {
                if left_tx.slots() >= frames && right_tx.slots() >= frames {
                    let _ = left_tx.push_entire_slice(left);
                    let _ = right_tx.push_entire_slice(right);
                }
            }

            // Adapt the rendered stereo pair to the device's actual
            // channel count.
            write_interleaved(chunk, left, right, channels, frames);

            // Meter the buffer the device was actually handed, not the
            // stereo scratch that fed it: a mono device folds left/right
            // into one channel before this point, and a channel count
            // above two leaves the extra channels zero-filled, which folds
            // in harmlessly.
            callback_peak = callback_peak.max(block_peak(&chunk[..frames * channels]));
        }

        self.scheduler.publish_midi_rt_diagnostics();
        self.scheduler.publish_timeline_rt_diagnostics();
        // Published last, after every block of this callback:
        // the snapshot's happens-before (GraphProgressSnapshot)
        // holds because everything it vouches for has already
        // been drained, rendered and popped above.
        self.scheduler.publish_graph_progress();
        // The cursor's channel, published on the same edge and for the same
        // reason: one write per callback, after every block of it, so a reader
        // between callbacks sees a position the engine actually reached.
        self.scheduler.publish_transport_position(
            timing.presentation_end.and_then(|presentation| {
                self.capture_clock.snapshot(presentation, self.sample_rate)
            }),
        );
        // The meter's channel, on the same edge and for the same reason. It
        // carries the whole callback's frame count because the hold window is
        // measured in frames the device consumed, not in blocks this loop
        // happened to split them into.
        self.scheduler
            .publish_meters(callback_peak, callback_frames as u64);
    }
}

/// The loudest sample the interleaved buffer the device was just handed
/// holds, whatever its channel layout.
///
/// Runs inside the audio deadline: one pass over the slice the callback just
/// wrote and that is still in cache, no allocation and no branch on data.
#[inline]
fn block_peak(written: &[f32]) -> f32 {
    written
        .iter()
        .fold(0.0f32, |peak, sample| peak.max(sample.abs()))
}
