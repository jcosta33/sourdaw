mod index;
#[cfg(test)]
pub(super) use index::{clip_id_bucket, CLIP_INDEX_CAPACITY};
pub(super) use index::{InsertClipError, TrackClips};

use crate::audio_thread::MAX_CALLBACK_FRAMES;
use crate::playback_windows::{PlaybackWindowReader, PlaybackWindowSource};
use std::ops::Range;
use std::sync::Arc;

/// Clips one track holds.
pub const MAX_TRACK_CLIPS: usize = 1024;

/// Where a clip's rendered span sits on the timeline and which part of its
/// source material that span plays.
///
/// Trimming moves the offsets; it never touches the source material, so a trim
/// is undone by restoring the placement.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ClipPlacement {
    /// Timeline frame at which the clip's first rendered sample sounds.
    pub start_frame: u64,
    /// Frames skipped at the head of the source material.
    pub source_offset_frames: u64,
    /// Frames rendered from the source. A span reaching past the end of the
    /// material renders silence there rather than wrapping or stopping short.
    pub length_frames: u64,
}

/// Where the playhead stands among the passes an active loop makes: on the
/// pass the transport entered on, or on a pass a loop wrap began.
///
/// Play start and a locate begin an entry pass; only a wrap ends it. Nothing
/// outside an active loop ever wraps, so a session that does not loop renders
/// every clip on its entry pass.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum LoopPass {
    #[default]
    Entry,
    AfterWrap,
}

/// Which passes round an active loop a clip sounds on.
///
/// A latency-compensated strip plays its material late by its hold, so near
/// a loop seam one piece of material belongs to only some passes: what the
/// hold pushes past the loop end lands at the loop start of every pass that
/// follows a wrap, and what it pulls in from before the loop start sounds
/// only on the pass the transport entered on. The producer splits a clip by
/// that law and states the scope of each part; the engine only honours it.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum ClipPassScope {
    #[default]
    EveryPass,
    EntryPass,
    AfterWrap,
}

impl ClipPassScope {
    pub const fn sounds_on(self, pass: LoopPass) -> bool {
        matches!(
            (self, pass),
            (Self::EveryPass, _)
                | (Self::EntryPass, LoopPass::Entry)
                | (Self::AfterWrap, LoopPass::AfterWrap)
        )
    }
}

/// How a clip's level enters and leaves.
///
/// A clip **always** fades, even when the user asked for no fade: a span that
/// begins or ends on a non-zero sample steps the output, and a step is a click.
/// `micro_fade_frames` is that anti-click floor, and it is also the shortest a
/// user's own fade is allowed to be — the same law the app's clip scheduler
/// applies, so a clip does not click on one backend and not on the other.
///
/// Either side may be suppressed. A span that continues an unbroken sound — the
/// second and later iterations of a loop, a region entered part-way — must not
/// re-fade at the seam, because that is an audible dip rather than an
/// anti-click, and `None` is how a caller says so.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ClipFade {
    /// Frames the user's own fade in spans, or `None` to suppress the head
    /// fade entirely. `Some(0)` is "no fade of the user's own", which still
    /// gets the anti-click floor.
    pub fade_in_frames: Option<u32>,
    /// The same, for the tail.
    pub fade_out_frames: Option<u32>,
    /// The anti-click floor, applied whether or not the user asked for a fade.
    pub micro_fade_frames: u32,
}

impl ClipFade {
    /// No fade at either edge and no floor — the shape a caller uses for a span
    /// that continues a sound on both sides.
    pub const NONE: Self = Self {
        fade_in_frames: None,
        fade_out_frames: None,
        micro_fade_frames: 0,
    };

    /// Both edges faded at the anti-click floor and nothing more, which is what
    /// an ordinary clip with no authored fade sounds like.
    pub const fn anti_click(micro_fade_frames: u32) -> Self {
        Self {
            fade_in_frames: Some(0),
            fade_out_frames: Some(0),
            micro_fade_frames,
        }
    }

    /// Frames the head fade actually spans over a clip `length_frames` long.
    ///
    /// A user fade is never shorter than the anti-click floor and never eats
    /// more than half the audible span, so a fade authored longer than the clip
    /// cannot swallow it or collide with the tail fade.
    fn head_frames(self, length_frames: u64) -> u64 {
        Self::resolve(self.fade_in_frames, self.micro_fade_frames, length_frames)
    }

    fn tail_frames(self, length_frames: u64) -> u64 {
        Self::resolve(self.fade_out_frames, self.micro_fade_frames, length_frames)
    }

    fn resolve(authored: Option<u32>, micro_fade_frames: u32, length_frames: u64) -> u64 {
        let Some(authored) = authored else {
            return 0;
        };
        u64::from(authored.max(micro_fade_frames)).min(length_frames / 2)
    }
}

/// How one clip sounds: its level, its edges, and how fast it reads its source.
///
/// Bundled rather than passed as loose arguments because the three travel
/// together through every command that installs or re-states a clip's playback,
/// and because the app's own clip command carries exactly these alongside the
/// placement.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ClipPlayback {
    /// The clip's own level, as a linear amplitude.
    pub gain: f32,
    pub fade: ClipFade,
    /// Source frames consumed per rendered frame. `1.0` reads the material
    /// untouched; anything else is varispeed — the rate and the pitch move
    /// together, which is what the app's `playbackRate` means and what an
    /// `AudioBufferSourceNode` does.
    ///
    /// The placement's `length_frames` is always measured on the timeline, not
    /// on the material: a clip that sounds for two seconds sounds for two
    /// seconds whatever its rate, and the rate decides how much material those
    /// two seconds consume.
    ///
    /// Pitch-preserving time stretch is **not** this field and is not
    /// implemented here. It is a different transform — it needs a phase vocoder
    /// or a granular stage with state of its own, which is a device, not a clip
    /// attribute — and pretending this field delivered it would silently
    /// transpose every stretched clip. A rate that is not positive and finite
    /// is refused rather than rounded to unity.
    pub playback_rate: f32,
}

impl ClipPlayback {
    /// A clip that plays its material untouched at `gain`, fading only enough
    /// not to click.
    pub const fn anti_click(gain: f32, micro_fade_frames: u32) -> Self {
        Self {
            gain,
            fade: ClipFade::anti_click(micro_fade_frames),
            playback_rate: 1.0,
        }
    }

    /// A clip that neither fades nor resamples — the shape for a caller that is
    /// asserting on the material itself.
    pub const fn at_gain(gain: f32) -> Self {
        Self {
            gain,
            fade: ClipFade::NONE,
            playback_rate: 1.0,
        }
    }

    /// Whether the renderer can read this playback at all. A rate of zero or
    /// less has no meaning as "source frames per rendered frame", and a
    /// non-finite one indexes nothing.
    pub(super) fn is_renderable(self) -> bool {
        self.playback_rate.is_finite() && self.playback_rate > 0.0
    }
}

/// A linear gain crossing measured from the uncut parent's first frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ClipFadeInterval {
    start: f64,
    end: f64,
    start_gain: f32,
    end_gain: f32,
}

impl ClipFadeInterval {
    /// Refuse invalid gains, empty spans and coordinates outside the range
    /// where whole frames can be represented exactly in f64.
    pub fn new(start: f64, end: f64, start_gain: f32, end_gain: f32) -> Option<Self> {
        const MAX_EXACT_FRAME: f64 = 9_007_199_254_740_992.0;
        if !start.is_finite()
            || !end.is_finite()
            || start.abs() > MAX_EXACT_FRAME
            || end.abs() > MAX_EXACT_FRAME
            || start >= end
            || !start_gain.is_finite()
            || !end_gain.is_finite()
            || !(0.0..=1.0).contains(&start_gain)
            || !(0.0..=1.0).contains(&end_gain)
        {
            return None;
        }
        Some(Self {
            start,
            end,
            start_gain,
            end_gain,
        })
    }

    #[inline]
    fn gain(self, offset: u64) -> f32 {
        let position = offset as f64;
        if position <= self.start {
            return self.start_gain;
        }
        if position >= self.end {
            return self.end_gain;
        }
        let fraction = (position - self.start) / (self.end - self.start);
        (f64::from(self.start_gain)
            + (f64::from(self.end_gain) - f64::from(self.start_gain)) * fraction) as f32
    }
}

/// One audio clip on a track, *referencing* its source material.
///
/// Resident channels are shared because one take becomes many clips: loop
/// passes, comp regions and gap fills each reference the same PCM. A
/// windowed clip carries its dedicated bounded reader endpoint instead.
///
/// Nothing on the audio thread ever drops one. A removed clip — and a track
/// removed with its clips inside it — leaves through the retirement ring as a
/// `RetiredTimelineObject`, and the reclaimer thread runs the destructor, so
/// the reference count is released off the callback like every other
/// deallocation the graph does.
pub struct TimelineClip {
    pub(super) clip_id: usize,
    pub(super) material: ClipMaterial,
    pub(super) placement: ClipPlacement,
    pub(super) playback: ClipPlayback,
    pub(super) pass_scope: ClipPassScope,
    pub(super) window: ClipWindow,
    fade_in_interval: Option<ClipFadeInterval>,
    fade_out_interval: Option<ClipFadeInterval>,
}

pub(super) enum ClipMaterial {
    Resident {
        left: Arc<[f32]>,
        /// Empty for a mono source, which is played to both outputs.
        right: Arc<[f32]>,
    },
    Windowed(Box<PlaybackWindowSource>),
}

/// Which stretch of a longer parent clip this clip sounds.
///
/// A producer that cuts a clip (`src/modules/AudioEngine`: at a loop seam,
/// `splitPlaybackAtLoopSeam`, or at the region end of an export) sends each
/// part as a window onto the whole parent, so the fade, the source read and the
/// gain are evaluated at the part's position inside the parent rather than as a
/// clip of their own: a fade that spans a cut keeps its slope across it, and
/// the parts together sound exactly the frames the parent would. The
/// placement's `source_offset_frames` is the parent's, and its `length_frames`
/// is the window's own.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ClipWindow {
    /// Frames from the parent's first frame to the window's first frame.
    pub parent_offset: u64,
    /// The parent clip's whole length, which its fades are resolved against.
    pub parent_length: u64,
    /// Frames at the window's end over which its level also ramps linearly to
    /// zero, on top of the parent's fades, so a cut that nothing continues does
    /// not click. Held to the window's length; `0` for a cut that continues.
    pub closing_fade_frames: u64,
}

impl TimelineClip {
    /// Build a clip on the control thread over material the caller already
    /// holds. `right` may be empty for mono material.
    pub fn new(
        clip_id: usize,
        left: Arc<[f32]>,
        right: Arc<[f32]>,
        placement: ClipPlacement,
        playback: ClipPlayback,
    ) -> Box<Self> {
        Box::new(Self {
            clip_id,
            material: ClipMaterial::Resident { left, right },
            placement,
            playback,
            pass_scope: ClipPassScope::EveryPass,
            fade_in_interval: None,
            fade_out_interval: None,
            window: ClipWindow {
                parent_offset: 0,
                parent_length: placement.length_frames,
                closing_fade_frames: 0,
            },
        })
    }

    /// Build a clip whose stereo PCM arrives in bounded native-rate windows.
    /// The off-callback reader is exclusive to this immutable source revision.
    /// Windowed playback admits unity rate, with PCM at the scheduler's rate.
    pub fn new_windowed(
        clip_id: usize,
        placement: ClipPlacement,
        playback: ClipPlayback,
        source_revision: u64,
        source_frames: u64,
    ) -> Option<(Box<Self>, PlaybackWindowReader)> {
        if playback.playback_rate != 1.0 {
            return None;
        }
        let (source, reader) = PlaybackWindowSource::new(source_revision, source_frames);
        let clip = Box::new(Self {
            clip_id,
            material: ClipMaterial::Windowed(source),
            placement,
            playback,
            pass_scope: ClipPassScope::EveryPass,
            fade_in_interval: None,
            fade_out_interval: None,
            window: ClipWindow {
                parent_offset: 0,
                parent_length: placement.length_frames,
                closing_fade_frames: 0,
            },
        });
        Some((clip, reader))
    }

    pub(super) fn has_windowed_source(&self) -> bool {
        matches!(self.material, ClipMaterial::Windowed(_))
    }

    /// The same clip, sounding only on the loop passes `scope` names.
    pub fn with_pass_scope(mut self: Box<Self>, scope: ClipPassScope) -> Box<Self> {
        self.pass_scope = scope;
        self
    }

    /// The same clip as a window onto a parent `window.parent_length` frames
    /// long, or `None` when the window would reach past the parent's end.
    pub fn with_window(mut self: Box<Self>, window: ClipWindow) -> Option<Box<Self>> {
        let window_end = window
            .parent_offset
            .checked_add(self.placement.length_frames)?;
        if window_end > window.parent_length {
            return None;
        }
        self.window = window;
        Some(self)
    }

    /// Replace either legacy edge with its parent-relative crossing.
    pub fn with_fade_intervals(
        mut self: Box<Self>,
        fade_in: Option<ClipFadeInterval>,
        fade_out: Option<ClipFadeInterval>,
    ) -> Box<Self> {
        self.fade_in_interval = fade_in;
        self.fade_out_interval = fade_out;
        self
    }

    pub const fn window(&self) -> ClipWindow {
        self.window
    }

    pub const fn clip_id(&self) -> usize {
        self.clip_id
    }

    pub const fn placement(&self) -> ClipPlacement {
        self.placement
    }

    pub const fn playback(&self) -> ClipPlayback {
        self.playback
    }

    pub const fn pass_scope(&self) -> ClipPassScope {
        self.pass_scope
    }

    fn intersection(&self, block_start: u64, frames: usize) -> Range<u64> {
        let clip_start = self.placement.start_frame;
        let clip_end = clip_start.saturating_add(self.placement.length_frames);
        let block_end = block_start.saturating_add(frames as u64);
        clip_start.max(block_start)..clip_end.min(block_end)
    }

    pub(super) fn render_on_span(
        &mut self,
        block_start: u64,
        frames: usize,
        pass: LoopPass,
        playback_epoch: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) {
        if !self.pass_scope.sounds_on(pass) {
            self.idle_windows(playback_epoch);
            return;
        }
        if self.has_windowed_source() {
            self.render_windowed(block_start, frames, playback_epoch, left, right);
        } else {
            self.render_into(block_start, frames, left, right);
        }
    }

    /// Ask for this span and the next possible render span. A window can be
    /// used from the middle when the playhead advances before it arrives.
    fn prepare_windows(&mut self, active: &Range<u64>, playback_epoch: u64) {
        let ClipMaterial::Windowed(source) = &mut self.material else {
            return;
        };
        let demand = if active.is_empty() {
            None
        } else {
            let start = self.placement.start_frame;
            let source_start = self
                .placement
                .source_offset_frames
                .saturating_add(self.window.parent_offset);
            let first = source_start.saturating_add(active.start - start);
            let lookahead_end = active
                .end
                .saturating_add(MAX_CALLBACK_FRAMES as u64)
                .min(start.saturating_add(self.placement.length_frames));
            let last = source_start.saturating_add(lookahead_end - start - 1);
            (first < source.length()).then(|| (first, last.min(source.length() - 1)))
        };
        source.prepare(playback_epoch, demand);
    }

    pub(super) fn idle_windows(&mut self, playback_epoch: u64) {
        if let ClipMaterial::Windowed(source) = &mut self.material {
            source.prepare(playback_epoch, None);
            source.count_gap(false);
            source.publish();
        }
    }

    fn render_windowed(
        &mut self,
        block_start: u64,
        frames: usize,
        playback_epoch: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) {
        let active = self.intersection(block_start, frames);
        self.prepare_windows(&active, playback_epoch);
        let ClipMaterial::Windowed(source) = &mut self.material else {
            return;
        };

        if active.is_empty() || active.start > block_start {
            source.count_gap(false);
        }
        let active_end = active.end;
        let parent_length = self.window.parent_length;
        let window_length = self.placement.length_frames;
        let closing = self.window.closing_fade_frames;
        let head = self.playback.fade.head_frames(parent_length);
        let tail = self.playback.fade.tail_frames(parent_length);
        for frame in active {
            let position = frame - self.placement.start_frame;
            let offset = self.window.parent_offset + position;
            let source_frame = self.placement.source_offset_frames.saturating_add(offset);
            if source_frame >= source.length() {
                source.count_gap(false);
                break;
            }
            let sample = source.sample(source_frame);
            source.count_gap(sample.is_none());
            if let Some([sample_left, sample_right]) = sample {
                let level = self.playback.gain
                    * clip_fade_envelope(
                        offset,
                        parent_length,
                        head,
                        tail,
                        self.fade_in_interval,
                        self.fade_out_interval,
                    )
                    * window_closing_envelope(position, window_length, closing);
                let out = (frame - block_start) as usize;
                left[out] += sample_left * level;
                right[out] += sample_right * level;
            }
        }
        if active_end < block_start.saturating_add(frames as u64) {
            source.count_gap(false);
        }
        source.publish();
    }

    pub(super) fn prime_windows(
        &mut self,
        block_start: u64,
        frames: usize,
        pass: LoopPass,
        epoch: u64,
    ) {
        if self.has_windowed_source() && self.pass_scope.sounds_on(pass) {
            self.prepare_windows(&self.intersection(block_start, frames), epoch);
            if let ClipMaterial::Windowed(source) = &mut self.material {
                source.publish();
            }
        }
    }

    /// Sum the part of this clip that falls inside `[block_start, block_start +
    /// frames)` into the track's signal, sample for sample.
    pub(super) fn render_into(
        &self,
        block_start: u64,
        frames: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) {
        let ClipMaterial::Resident {
            left: material_left,
            right: material_right,
        } = &self.material
        else {
            return;
        };
        let start = self.placement.start_frame;
        let active = self.intersection(block_start, frames);
        if active.is_empty() {
            return;
        }
        let window = self.window;
        let head = self.playback.fade.head_frames(window.parent_length);
        let tail = self.playback.fade.tail_frames(window.parent_length);
        let unity_rate = self.playback.playback_rate == 1.0;

        for frame in active {
            // Fades and the source read are the parent's: a window is a stretch
            // of the parent clip, never a clip of its own.
            let position = frame - start;
            let parent_offset = window.parent_offset + position;
            // Unity keeps whole-sample indexing rather than interpolating a
            // fraction that is exactly zero: an unresampled clip must reach the
            // mix bit for bit, and interpolation through `f64` would not
            // promise that.
            let Some((sample_left, sample_right)) = (if unity_rate {
                Self::sample_at(
                    material_left,
                    material_right,
                    self.placement.source_offset_frames + parent_offset,
                )
            } else {
                self.resampled_at(parent_offset, material_left, material_right)
            }) else {
                // Material shorter than the placement plays out and leaves the
                // rest of the span silent. The read position only grows, so
                // nothing after this frame can be in range either.
                return;
            };

            let level = self.playback.gain
                * clip_fade_envelope(
                    parent_offset,
                    window.parent_length,
                    head,
                    tail,
                    self.fade_in_interval,
                    self.fade_out_interval,
                )
                * window_closing_envelope(
                    position,
                    self.placement.length_frames,
                    window.closing_fade_frames,
                );
            let out = (frame - block_start) as usize;
            left[out] += sample_left * level;
            right[out] += sample_right * level;
        }
    }

    /// The frame of material at a whole source index, or `None` past its end.
    fn sample_at(left: &[f32], right: &[f32], source_index: u64) -> Option<(f32, f32)> {
        let source_index = usize::try_from(source_index).ok()?;
        let &sample_left = left.get(source_index)?;
        let sample_right = right.get(source_index).copied().unwrap_or(sample_left);
        Some((sample_left, sample_right))
    }

    /// The frame of material `offset` rendered frames into the clip at a rate
    /// other than unity, linearly interpolated between the two source frames it
    /// falls between.
    ///
    /// Linear interpolation is the deliberate floor, not the intent: it is
    /// exact at unity (which never reaches here), monotonic, allocation-free
    /// and stateless, and its error is a gentle high-frequency roll-off rather
    /// than the aliasing a nearest-neighbour read produces. A resampler with a
    /// longer kernel belongs behind the same call and changes nothing about
    /// this contract.
    fn resampled_at(&self, offset: u64, left: &[f32], right: &[f32]) -> Option<(f32, f32)> {
        let position = self.placement.source_offset_frames as f64
            + offset as f64 * f64::from(self.playback.playback_rate);
        let base = position.floor();
        let index = if base >= 0.0 {
            base as u64
        } else {
            return None;
        };
        let fraction = (position - base) as f32;

        let (left_base, right_base) = Self::sample_at(left, right, index)?;
        // The last frame of the material has no successor to interpolate
        // toward; holding it is the only reading that does not invent one.
        let (left_next, right_next) =
            Self::sample_at(left, right, index + 1).unwrap_or((left_base, right_base));

        Some((
            left_base + (left_next - left_base) * fraction,
            right_base + (right_next - right_base) * fraction,
        ))
    }
}

/// The clip's own fade envelope at `offset` rendered frames into a clip
/// `length` frames long, with `head` and `tail` already resolved against that
/// length.
///
/// Linear on both edges, reaching full level exactly `head` frames in and zero
/// exactly at the end, so the first rendered frame of a faded head and the
/// frame after a faded tail are both silent — which is the whole point.
#[inline]
fn clip_fade_envelope(
    offset: u64,
    length: u64,
    head: u64,
    tail: u64,
    fade_in: Option<ClipFadeInterval>,
    fade_out: Option<ClipFadeInterval>,
) -> f32 {
    let head_gain = if let Some(interval) = fade_in {
        interval.gain(offset)
    } else if head > 0 && offset < head {
        offset as f32 / head as f32
    } else {
        1.0
    };
    let tail_gain = if let Some(interval) = fade_out {
        interval.gain(offset)
    } else if tail > 0 && offset >= length - tail {
        (length - offset) as f32 / tail as f32
    } else {
        1.0
    };
    head_gain * tail_gain
}

/// The close a cut window puts on its own last frames: full until `closing`
/// frames remain before its end, then linear towards zero there. `position` is
/// inside the window.
#[inline]
fn window_closing_envelope(position: u64, window_length: u64, closing: u64) -> f32 {
    let closing = closing.min(window_length);
    let remaining = window_length - position;
    if remaining >= closing {
        return 1.0;
    }
    remaining as f32 / closing as f32
}
