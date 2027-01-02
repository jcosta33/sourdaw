//! The hosted Levain sampler body.

use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiControlEvent;
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::patch::precedence_first;
use crate::scheduler::devices::resting::is_block_silent;
use crate::scheduler::midi_rules::member_channel;
use crate::scheduler::midi_rules::CC_RESET_ALL_CONTROLLERS;
use crate::scheduler::midi_rules::CC_SUSTAIN_PEDAL;
use crate::timeline::BuiltinParamName;
use daw_dsp::levain::LevainInstance;
use daw_dsp::levain::LEVAIN_BLOCK_FRAMES;

/// Note-voices one hosted Levain can sound at once.
///
/// The figure the web runtime builds its own instance with
/// (`new LevainInstance(sampleRate, 64)`), so a strip that
/// moves between the two runtimes steals voices at the same point rather than
/// sounding different under load.
pub(in crate::scheduler::devices) const LEVAIN_MAX_VOICES: u32 = 64;

/// Frames one hosted Levain run renders.
///
/// The web runtime's render quantum: the worklet drains every message stamped
/// inside the block about to render and then makes one `process` call for
/// that block (`LevainProcessor.process`), so a
/// scheduled note sounds from the head of the 128-frame block holding its
/// frame. The instrument takes no per-note sample offset —
/// `note_on_with_channel` carries a note, a velocity and a channel and
/// nothing else — so the run length *is* the timing resolution, and the host
/// splits a callback into runs this long to land a note on the run the
/// worklet lands it on.
///
/// The runs are counted from the span's own frame 0 rather than from the
/// absolute origin the worklet grids from, so a span starting off that grid —
/// after a loop seam, or under a device callback whose period is not a multiple
/// of 128 — sounds a note up to `LEVAIN_RUN_FRAMES - 1` frames from where the
/// worklet lands it. Grand Boule closed that gap by gaining an offset-aware
/// note API; this instrument still has none, so the run boundary remains the
/// whole of its timing resolution.
///
/// Well inside [`LEVAIN_BLOCK_FRAMES`], the ceiling the instrument's own
/// channel buffers impose: the run is the finer of the two figures, and the
/// only one note timing depends on.
pub(in crate::scheduler::devices) const LEVAIN_RUN_FRAMES: usize = 128;

/// The bound [`LevainBody::render_run`] reads the instrument's channel buffers
/// under, refused at compile time rather than asserted at render time. A run
/// longer than the buffers would read past both of them through the raw
/// pointers `process` returns, so the figure above may never be raised past the
/// instrument's own ceiling.
const _: () = assert!(LEVAIN_RUN_FRAMES <= LEVAIN_BLOCK_FRAMES);

/// The names that must land on a Levain before every other entry in its patch:
/// none.
///
/// No arm of `LevainEngine::set_param`
/// makes one record name overwrite
/// another's input. Each stores, clamps or scales the field it names, or
/// re-derives derived state from an input it holds: `humanize` writes the
/// humanizer's `amount` and none of the `humanize_*_max` config fields it scales
/// (`Humanizer::set_amount`); `attack` and `release`
/// each write their own half of the envelope scaling and then push the pair
/// recomposed from both halves rather than from the half just written
/// (`effective_envelope_scaling`), so neither undoes the other;
/// `expression_dynamic_crossfade_time` updates the dynamic crossfader's time in
/// place, preserving its CC1 position, target and curve; and a
/// `mic_<n>_<name>` address reaches one field of one mic
/// position.
///
/// The `expression_vibrato_*` range names re-derive the active depth and rate
/// from the depth control `vibrato_depth` and CC2 store
/// (`VibratoLfo::apply_depth_control`), so a record's
/// range and control compose in whatever order they arrive.
///
/// Kept as a law rather than special-cased at the call site so the record build
/// stays one code path with the other bodies': a Levain name that does come to
/// alias another is answered here, where every other body answers it.
pub(in crate::scheduler::devices) const LEVAIN_PATCH_PRECEDENCE: &[&str] = &[];

/// The Levain sampler, hosted as a built-in instrument body.
///
/// Boxed inside [`PluginCore`] for the reason given on [`FermenterBody`]: a
/// `GraphCommand` moves through a fixed-size ring, and inline this body's
/// sixty-four voices, its zone map, its per-mic realism and tone sections and
/// its two 4096-frame channel buffers would set the size of every command the
/// engine sends.
///
/// This hosts [`LevainInstance`], the object the browser worklet drives, so
/// an instrument sounds the same under both runtimes
/// rather than one of them re-deriving the sampler.
///
/// ## What this body holds, and what it does not
///
/// The bank. A sampler with no bank has nothing to sound, and loading one
/// allocates, so the instance arrives loaded from the control thread
/// ([`PluginCore::levain_with_patch`]) and this body neither loads nor names a
/// bank source. Everything past the bank — the zones, the articulations, the
/// mic positions, the realism layer the loaded instrument id selects — is the
/// instance's own state, reached through the two doors below.
pub struct LevainBody {
    instance: LevainInstance,
    /// Whether this instrument's sustain pedal is down.
    ///
    /// Mirrored here because the instrument publishes no reader for it and
    /// [`Self::silence_pedal_held_voices`] has to know: a Levain holding the
    /// pedal routes every `note_off` into its deferred queue
    /// (`LevainEngine::note_off`), so the note-offs a stop pays would leave the
    /// voices ringing with nothing coming to release them.
    sustain_held: bool,
    settle_runs_remaining: u16,
    quiet_runs: u8,
    #[cfg(test)]
    pub(in crate::scheduler) rested_runs: u64,
}

impl LevainBody {
    /// Take an instance the caller loaded, on the control thread.
    ///
    /// Takes it rather than building it because a bank load is a sequence of
    /// allocations the audio thread may not perform and this
    /// signature carries nothing a bank could be read from; see
    /// [`PluginCore::levain_with_patch`], the only caller.
    pub(in crate::scheduler::devices) fn new(instance: LevainInstance) -> Self {
        Self {
            instance,
            sustain_held: false,
            settle_runs_remaining: 0,
            quiet_runs: 0,
            #[cfg(test)]
            rested_runs: 0,
        }
    }

    /// Render this instrument's material for the block and sum it into the
    /// pair, delivering each queued note in the run that holds its frame.
    ///
    /// Summed rather than written because an instrument is a generator: what it
    /// produces joins whatever already stands at its place in the chain.
    ///
    /// The block is split into runs of at most [`LEVAIN_RUN_FRAMES`], each one
    /// a whole `process` call, and every event whose frame falls inside a run is
    /// delivered before that run renders — the split [`ToasterBody::process`]
    /// takes, for the same reason: the instrument has no note API carrying a
    /// sample offset, so the run boundary is the whole of the timing resolution
    /// available, and it is exactly the resolution the web runtime has.
    ///
    /// Nothing here allocates: the runs write into buffers the instrument
    /// already owns, and a note is a call rather than a queued message.
    pub(in crate::scheduler::devices) fn process(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
        events: &[MidiNoteEvent],
    ) {
        self.process_with_resting(left, right, frames, events, true);
    }

    pub(in crate::scheduler::devices) fn process_with_resting(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
        events: &[MidiNoteEvent],
        resting_enabled: bool,
    ) {
        let mut next_event = 0;
        let mut rendered = 0;
        while rendered < frames {
            let run_end = rendered + (frames - rendered).min(LEVAIN_RUN_FRAMES);
            while let Some(event) = events.get(next_event) {
                // The last run takes everything still queued: an event stamped
                // past the block it was handed with would otherwise fall
                // through every run and never sound at all.
                let at = (event.frame_offset as usize).min(frames - 1);
                if at >= run_end {
                    break;
                }
                self.deliver(event);
                next_event += 1;
            }
            if resting_enabled
                && self.settle_runs_remaining == 0
                && self.instance.active_voices() == 0
                && self.quiet_runs >= 2
            {
                #[cfg(test)]
                {
                    self.rested_runs += 1;
                }
            } else {
                self.settle_runs_remaining = self.settle_runs_remaining.saturating_sub(1);
                let run_silent =
                    self.render_run(&mut left[rendered..run_end], &mut right[rendered..run_end]);
                if self.instance.active_voices() == 0 && run_silent {
                    self.quiet_runs = self.quiet_runs.saturating_add(1);
                } else {
                    self.quiet_runs = 0;
                }
            }
            rendered = run_end;
        }
    }

    /// Sound or release one note, at the head of the run about to render.
    ///
    /// A note-off narrows to the member channel its note-on sounded on, so
    /// releasing one key cannot silence a different note holding the same pitch
    /// on another channel — the engine honours that narrowing
    /// (`LevainVoicePool::release_note_matching` skips a voice whose channel
    /// differs). A channel MIDI has no
    /// address for narrows to nothing ([`member_channel`]), and the note-off
    /// then releases every voice at that pitch: that is the rule
    /// [`FermenterBody::push_event`] already applies for the same reason, and
    /// the rule the worklet applies for a message carrying no channel at all
    /// (`_dispatch`, which calls the unnarrowed
    /// `note_off` there). A key nothing can ever lift is the one outcome worse
    /// than releasing more than was asked.
    ///
    /// The velocity crosses on the MIDI scale because `LevainEngine::note_on`
    /// divides by 127 itself; dividing here as well would
    /// sound every note at a hundredth of its written dynamic.
    ///
    /// A note-on carrying velocity 0 sounds rather than releasing. The engine
    /// does not read it as a release and neither does the worklet's `noteOn`
    /// arm, and `is_note_on` is the whole of what a [`MidiNoteEvent`] means by
    /// a release everywhere else in this file, so folding the MIDI running-
    /// status convention in here alone would make the native strip diverge
    /// from the web strip on the same event.
    ///
    /// A note-on carrying an articulation takes the articulated door, which is
    /// the same door the worklet's `noteOn` arm calls for a note whose clip
    /// states one; one carrying none takes the plain
    /// door and sounds on the articulation the device already stands on. A
    /// release addresses a key rather than selecting a sound, so it has no
    /// articulated form to take.
    pub(in crate::scheduler::devices) fn deliver(&mut self, event: &MidiNoteEvent) {
        match event.message {
            MidiChannelMessage::Note => {
                let channel = member_channel(event.channel);
                if event.is_note_on {
                    self.quiet_runs = 0;
                    // An unaddressable channel still sounds: the key went down, and the
                    // base member channel is where a note with no channel of its own
                    // belongs.
                    let channel = channel.unwrap_or(0);
                    match event.articulation_id {
                        Some(articulation) => self.instance.note_on_with_channel_and_articulation(
                            event.note,
                            event.velocity,
                            channel,
                            articulation,
                        ),
                        None => {
                            self.instance
                                .note_on_with_channel(event.note, event.velocity, channel)
                        }
                    }
                    return;
                }
                match channel {
                    Some(channel) => self.instance.note_off_on_channel(event.note, channel),
                    None => self.instance.note_off(event.note),
                }
            }
            MidiChannelMessage::ControlChange { controller, value } => {
                self.control_change(MidiControlEvent {
                    controller,
                    value,
                    channel: event.channel,
                });
            }
            MidiChannelMessage::PitchBend { .. } | MidiChannelMessage::ChannelPressure { .. } => {}
        }
    }

    /// Apply one live controller message to this instrument.
    ///
    /// Every controller reaches the instrument verbatim, through the same
    /// `handle_cc` door the browser worklet posts to:
    /// the engine owns which numbers it understands — expression, dynamics,
    /// vibrato, the sustain pedal, the articulation switch its bank
    /// configured — so this body owns no vocabulary of its own to filter by,
    /// and one it filtered would be a controller the two carriers disagreed
    /// about.
    ///
    /// The value crosses as the raw 7-bit byte the wire carries, because that
    /// is what `LevainEngine::handle_cc` reads. The sustain mirror applies the
    /// same nonzero-holds law the engine does, so the mirror is up exactly
    /// while the instrument is deferring note-offs and a stop kills precisely
    /// the voices a pedal at any nonzero position holds.
    ///
    /// No channel: the instrument's controller surface is per-instrument rather
    /// than per-member-channel, so there is nothing here for one to address.
    ///
    /// Real-time safe: every arm the instrument takes stores or recomputes over
    /// state its constructor already sized.
    pub(in crate::scheduler::devices) fn control_change(&mut self, event: MidiControlEvent) {
        self.settle_runs_remaining = 16;
        if event.controller == CC_RESET_ALL_CONTROLLERS {
            // RP-015 Reset All Controllers: lift sustain and reset modulation,
            // breath, and expression; leave CC7 volume untouched.
            self.sustain_held = false;
            self.instance.handle_cc(CC_SUSTAIN_PEDAL, 0);
            self.instance.handle_cc(1, 0);
            self.instance.handle_cc(2, 0);
            self.instance.handle_cc(11, 127);
            return;
        }
        if event.controller == CC_SUSTAIN_PEDAL {
            // Sustain is a continuous position, not a halfway latch: any
            // nonzero value holds and only 0 lifts — the same law the engine
            // itself applies (`LevainEngine::handle_cc`), so this mirror is
            // up exactly while the instrument defers note-offs.
            self.sustain_held = event.value > 0;
        }
        self.instance.handle_cc(event.controller, event.value);
    }

    /// Silence the instrument at a stop or a locate without lifting its pedal.
    ///
    /// The same law [`GrandBouleBody::silence_pedal_held_voices`] is held to,
    /// for the same reason: with the sustain pedal down this instrument's
    /// `note_off` defers rather than releases, so the note-offs a stop queues
    /// cannot discharge the voices and the instrument would ring on. The kill
    /// is what the Web Audio carrier's own stop does, and it clears the
    /// deferred queue with it, so a later pedal-up fires nothing at a voice
    /// that is already gone.
    ///
    /// The pedal itself is left where it stands: the player's foot has not
    /// moved.
    ///
    /// Nothing happens on an unpedalled body — its queued note-offs release the
    /// voices on their own envelopes, which is the better sound.
    pub(in crate::scheduler::devices) fn silence_pedal_held_voices(&mut self) -> bool {
        if !self.sustain_held {
            return false;
        }
        self.settle_runs_remaining = 16;
        self.instance.all_notes_off();
        true
    }

    /// Render one run into the instrument's own buffers, sum them out, and
    /// answer whether the rendered run itself was completely silent.
    pub(in crate::scheduler::devices) fn render_run(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        let run = left.len();
        // The right pointer is derived after the render, never before: the
        // render takes a mutable reborrow of each buffer and writes through it,
        // which under the aliasing model retires any pointer derived from an
        // earlier shared borrow of that buffer. Derived afterwards, both
        // pointers stay valid until the next mutation of the instance.
        let rendered_left = self.instance.process(run as u32);
        let rendered_right = self.instance.get_right_ptr();
        // SAFETY: both pointers were derived after the render and name the
        // instrument's own channel buffers, which `LevainInstance::new` sizes
        // at daw-dsp's own `LEVAIN_BLOCK_FRAMES` (imported above, 4096) and no
        // method resizes; `run` is bounded by `LEVAIN_RUN_FRAMES`, 128, which
        // the compile-time assertion above holds inside that capacity, so
        // `process` renders every frame read here without clamping and each
        // slice lies inside the allocation it names. The two buffers are
        // separate heap allocations, so the pair of slices aliases nothing, and
        // neither aliases the callback's own `left`/`right`. Nothing mutates
        // the instrument between the render and this copy.
        let rendered_left = unsafe { std::slice::from_raw_parts(rendered_left, run) };
        // SAFETY: `rendered_right` names the instrument's separate right
        // buffer, sized and bounded exactly as the left one above, and nothing
        // mutates the instrument before this copy.
        let rendered_right = unsafe { std::slice::from_raw_parts(rendered_right, run) };
        let silent = is_block_silent(rendered_left, rendered_right, run);
        for (out, sample) in left.iter_mut().zip(rendered_left) {
            *out += *sample;
        }
        for (out, sample) in right.iter_mut().zip(rendered_right) {
            *out += *sample;
        }
        silent
    }

    /// Write one of the sampler's own parameters by name.
    ///
    /// Every name reaches the instance verbatim: the vocabulary is a flat
    /// record of the engine's own snake_case names, including the
    /// `mic_<n>_<name>` addresses the engine parses itself
    /// (`LevainEngine::handle_mic_param`), so this body owns no spelling and no
    /// unit of its own to convert.
    ///
    /// Real-time safe: the name arrives inline in the command
    /// ([`BuiltinParamName`]), the instrument resolves it by comparison, and
    /// every arm stores, clamps or recomputes over state the constructor
    /// already sized — `expression_dynamic_crossfade_time` updates the fixed-size
    /// crossfader's time constant in place without allocating
    /// (`DynamicCrossfader`).
    pub(in crate::scheduler::devices) fn set_param(&mut self, name: &str, value: f32) {
        self.settle_runs_remaining = 16;
        self.instance.set_param(name, value);
    }

    /// Apply a whole patch, on the control thread, before this body crosses the
    /// command ring.
    ///
    /// Every entry lands through [`Self::set_param`], the same door a live write
    /// arrives at: there is no name this thread may run and the audio thread may
    /// not, and none a saved record must be refused, so there is no reason to
    /// reach past that door.
    ///
    /// Ordered through [`precedence_first`] and
    /// [`BuiltinEffectType::patch_precedence`] like every other body's patch,
    /// even though [`LEVAIN_PATCH_PRECEDENCE`] is empty and the ordering is the
    /// identity: one code path, so a future aliasing pair is answered where the
    /// others are.
    pub(in crate::scheduler::devices) fn load_patch(&mut self, patch: &[(BuiltinParamName, f32)]) {
        for (name, value) in precedence_first(
            patch,
            BuiltinParamName::as_str,
            BuiltinEffectType::Levain.patch_precedence(),
        ) {
            let Some(name) = name.as_str() else {
                continue;
            };
            self.set_param(name, value);
        }
    }

    /// The group delay this body reports: none.
    ///
    /// The instrument produces its material in the block it was asked for and
    /// delays nothing on the way out. Every stage of `LevainEngine::process_block`
    /// is a per-sample read of state the block itself advances — the voices, the
    /// realism layer, the tone macro, the mic mixer — and none of them holds a
    /// delay line. The mic mix applies no delay: each mic position's recording
    /// already carries its own arrival time, so the mixer only sets level and
    /// pan. Nothing a patch or a live write can do makes this figure move.
    ///
    /// Declaring none is not the same as declaring zero, and this body declares
    /// none: [`PluginCore::declared_latency_frames`] answers `None` for it, on
    /// the Toaster's arm, so no [`GraphCommand::SetEffectLatency`] follows its
    /// registration. There is no figure a later write could move, because the
    /// instance publishes no latency to re-read at all.
    pub fn latency_samples(&self) -> u32 {
        0
    }
}

#[cfg(test)]
mod tests;
