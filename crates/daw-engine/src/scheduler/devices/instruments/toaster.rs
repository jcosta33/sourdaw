//! The hosted Toaster drum-machine body.

use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::patch::precedence_first;
use crate::timeline::BuiltinParamName;
use daw_dsp::primitives::ProcessLifecycle;
use daw_dsp::toaster::ToasterInstance;

/// Pads one hosted Toaster addresses.
///
/// The figure the web host constructs its own worklet instance with
/// (`TOASTER_PAD_COUNT`), so a kit that moves between the two runtimes finds
/// the same grid on both. It is also the size of the two note banks
/// [`toaster_pad_for_note`] maps and the bound
/// [`toaster_pad_key`] refuses a pad address past.
pub(in crate::scheduler::devices) const TOASTER_PAD_COUNT: u32 = 16;

/// Frames one hosted Toaster run renders.
///
/// The web runtime's render quantum: the worklet drives the instrument 128
/// frames at a time and voices a framed message as soon as the block about to
/// render is the one holding its frame. The instrument takes no per-hit sample
/// offset — unlike Grand Boule's, which gained one — so the run length *is* the
/// timing resolution, and the host splits a callback into runs this long to
/// land a hit on the run the worklet lands it on.
///
/// Unlike [`GRAND_BOULE_RUN_FRAMES`] this figure cannot be refused against the
/// instrument's own ceiling at compile time: `ToasterInstance` keeps its
/// 4096-frame capacity private (`MAX_BLOCK_SIZE`, neither `pub` nor
/// re-exported). The run is held well inside that capacity by being this
/// constant rather than bound to an export, because exporting the capacity
/// would change the daw-dsp package's hash and rebuild a committed wasm
/// artifact for a number no renderer reads.
pub(in crate::scheduler::devices) const TOASTER_RUN_FRAMES: usize = 128;

/// The MIDI note every hosted pad is struck with.
///
/// The web transport pins `TOASTER_NEUTRAL_MIDI_NOTE` for every clip hit, so a
/// clip note addresses a pad and transposes nothing: the pitch of a hit is the
/// pad's own `tune`. `DrumVoice::trigger` reads `midi_note - 60`, so this is
/// the value that leaves a pad untransposed.
pub(in crate::scheduler::devices) const TOASTER_NEUTRAL_MIDI_NOTE: u8 = 60;

/// The note the low pad bank starts at — General MIDI's drum octave, so a part
/// written against any other drum instrument already lands on the grid.
pub(in crate::scheduler::devices) const TOASTER_LOW_BANK_START: u8 = 36;

/// The note the high pad bank starts at, which is the pad grid's own octave.
pub(in crate::scheduler::devices) const TOASTER_HIGH_BANK_START: u8 = 60;

/// The prefix a per-pad parameter name carries, which is what tells a pad
/// address from one of the kit's own names.
pub(in crate::scheduler::devices) const TOASTER_PAD_PREFIX: &str = "pad";

/// The one name in the Toaster's vocabulary whose unit differs between the
/// record and the instrument — see [`ToasterBody::set_param`].
pub(in crate::scheduler::devices) const TOASTER_DELAY_TIME: &str = "delay_time";

/// Milliseconds in one second, the conversion [`ToasterBody::set_param`]
/// applies to [`TOASTER_DELAY_TIME`].
pub(in crate::scheduler::devices) const MILLISECONDS_PER_SECOND: f32 = 1000.0;

/// The names that must land on a Toaster before every other entry in its patch:
/// each pad's engine selection, in pad order.
///
/// `Pad::set_param("engine_type")` calls `reset_engine_params`, which puts
/// `snappy`, `noise_color`, `base_freq`, `pitch_amount`, `pitch_decay`,
/// `noise_level`, `mod_ratio`, `mod_amount` and `feedback` back to their
/// construction values. So a patch
/// carrying both `pad3_engine_type` and `pad3_base_freq` must write the engine
/// type first, whatever order the record's keys arrive in — a record off the
/// wire has no order of its own — or the pad opens on the engine the record
/// names carrying the defaults of the voice it described.
///
/// Nothing else in the vocabulary rewrites another name: every other arm of
/// `Pad::set_param` and of `ToasterEngine::set_param` stores the one field it
/// names, and `open` — the one pad name that reads like a mode — is not among
/// the fields the reset touches.
pub(in crate::scheduler::devices) const TOASTER_PATCH_PRECEDENCE: &[&str] = &[
    "pad0_engine_type",
    "pad1_engine_type",
    "pad2_engine_type",
    "pad3_engine_type",
    "pad4_engine_type",
    "pad5_engine_type",
    "pad6_engine_type",
    "pad7_engine_type",
    "pad8_engine_type",
    "pad9_engine_type",
    "pad10_engine_type",
    "pad11_engine_type",
    "pad12_engine_type",
    "pad13_engine_type",
    "pad14_engine_type",
    "pad15_engine_type",
];

/// The pad a `pad<N>_<name>` parameter addresses and the pad-side name it
/// carries, or `None` for a name that addresses no pad.
///
/// The record's own spelling: the web host maps a kit's camelCase pad fields
/// onto these snake_case names (`PAD_PARAM_MAP`) and addresses the pad by
/// index, so the index has to be read back out of the name on this side.
///
/// `None` covers every pad-shaped name that names no pad — no digits, a pad at
/// or past [`TOASTER_PAD_COUNT`], or an empty pad-side name — and
/// [`ToasterBody::set_param`] drops those silently, the way the pad engine drops
/// a name it does not have.
pub(in crate::scheduler::devices) fn toaster_pad_key(name: &str) -> Option<(u8, &str)> {
    let addressed = name.strip_prefix(TOASTER_PAD_PREFIX)?;
    let index_end = addressed
        .find(|character: char| !character.is_ascii_digit())
        .unwrap_or(addressed.len());
    let (index, separated) = addressed.split_at(index_end);
    let pad: u32 = index.parse().ok()?;
    if pad >= TOASTER_PAD_COUNT {
        return None;
    }
    let pad_key = separated.strip_prefix('_')?;
    if pad_key.is_empty() {
        return None;
    }
    Some((pad as u8, pad_key))
}

/// The pad a note addresses, or `None` for a note in neither bank.
///
/// A mirror of `resolveToasterPadIndex`, the rule the web transport applies
/// to a clip note before it reaches the worklet: [`TOASTER_LOW_BANK_START`]
/// is General MIDI's drum octave and [`TOASTER_HIGH_BANK_START`] the pad
/// grid's own, each sixteen pads wide. A
/// note in neither bank addresses no pad and sounds nothing, which is what the
/// web does with it too.
pub(in crate::scheduler::devices) fn toaster_pad_for_note(note: u8) -> Option<u8> {
    [TOASTER_LOW_BANK_START, TOASTER_HIGH_BANK_START]
        .into_iter()
        .find_map(|bank_start| {
            let pad = note.checked_sub(bank_start)?;
            (u32::from(pad) < TOASTER_PAD_COUNT).then_some(pad)
        })
}

/// The Toaster drum machine, hosted as a built-in instrument body.
///
/// Boxed inside [`PluginCore`] for the reason given on [`FermenterBody`]: a
/// `GraphCommand` moves through a fixed-size ring, and inline this body's
/// thirty-two voices, sixteen pads, four bus buffers and its
/// thirty-four-channel output buffer would set the size of every command the
/// engine sends.
///
/// This hosts [`ToasterInstance`], the object the browser worklet drives, so
/// a kit sounds the same under both runtimes rather than one of them
/// re-deriving the machine.
///
/// ## What this body reads, and what it does not
///
/// The instance renders a per-pad tap pair alongside its parent mix, and this
/// body reads the parent mix alone. That is the whole of what a strip carrying
/// one device hears: no pad is dry-routed away from the mix
/// (`ToasterInstance::set_pad_dry_routed` is never called here, so the routing
/// mask stays empty and every pad contributes to it), and the native chain has
/// no per-pad output surface to send the taps to.
pub struct ToasterBody {
    instance: ToasterInstance,
    #[cfg(test)]
    pub(in crate::scheduler) rested_runs: u64,
}

impl ToasterBody {
    /// Build the drum machine on the control thread — it allocates its voice
    /// pool, its pads, its transient shapers, its four bus buffers and its
    /// output buffer, none of which the audio thread may do.
    pub(in crate::scheduler::devices) fn new(sample_rate: f32) -> Self {
        Self {
            instance: ToasterInstance::new(sample_rate, TOASTER_PAD_COUNT),
            #[cfg(test)]
            rested_runs: 0,
        }
    }

    /// Render this instrument's material for the block and sum it into the
    /// pair, striking each queued hit in the run that holds its frame.
    ///
    /// Summed rather than written because an instrument is a generator: what it
    /// produces joins whatever already stands at its place in the chain.
    ///
    /// The block is split into runs of at most [`TOASTER_RUN_FRAMES`], each one
    /// a whole `process` call, and every event whose frame falls inside a run is
    /// delivered before that run renders. The instrument has no note API
    /// carrying a sample offset, so the run boundary is the whole of the timing
    /// resolution available, and it is exactly the resolution the web runtime
    /// has.
    ///
    /// This block is one span, and the runs are counted from that span's own
    /// frame 0 rather than from the timeline's absolute frame 0 the worklet
    /// grids its own runs from, so parity with the worklet is exact only when
    /// the span itself starts on the absolute 128-frame grid; a span starting
    /// off it sounds a hit up to `TOASTER_RUN_FRAMES - 1` frames from where the
    /// worklet lands it. [`GrandBouleBody::process`] takes the same split but no
    /// longer pays that cost on its notes: its instrument gained an offset-aware
    /// note API, and this one has none.
    ///
    /// Nothing here allocates: the runs write into buffers the instrument
    /// already owns, and a hit is a call rather than a queued message.
    #[cfg(test)]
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
            let run = (frames - rendered).min(TOASTER_RUN_FRAMES);
            let run_end = rendered + run;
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
            if resting_enabled && self.instance.lifecycle_state() == ProcessLifecycle::SLEEP_CODE {
                self.instance.advance_silence(run as u32);
                #[cfg(test)]
                {
                    self.rested_runs += 1;
                }
            } else {
                self.render_run(&mut left[rendered..run_end], &mut right[rendered..run_end]);
            }
            rendered = run_end;
        }
    }

    /// Strike or release one pad, at the head of the run about to render.
    ///
    /// A note in neither bank sounds nothing: it addresses no pad, and the web
    /// transport drops it the same way rather than folding it onto a pad it was
    /// not written for.
    ///
    /// The velocity crosses on the MIDI scale because `ToasterEngine::note_on`
    /// divides by 127 itself; dividing here as well would sound every hit at a
    /// hundredth of its written dynamic.
    ///
    /// A pad's voices keep the channel and source voice identity of the hit, so
    /// a release can address one source's hit when another source shares the
    /// pad and channel.
    pub(in crate::scheduler::devices) fn deliver(&mut self, event: &MidiNoteEvent) {
        // A pad is struck by a key and nothing else.
        if !event.is_note() {
            return;
        }
        let Some(pad) = toaster_pad_for_note(event.note) else {
            return;
        };
        let channel = u8::try_from(event.channel)
            .ok()
            .filter(|channel| *channel < 16);
        if event.is_note_on {
            if let Some(voice_id) = event.voice_id {
                self.instance.note_on_with_voice(
                    pad,
                    f32::from(event.velocity),
                    TOASTER_NEUTRAL_MIDI_NOTE,
                    channel.unwrap_or(0),
                    voice_id,
                );
            } else if let Some(channel) = channel {
                self.instance.note_on_with_channel(
                    pad,
                    f32::from(event.velocity),
                    TOASTER_NEUTRAL_MIDI_NOTE,
                    channel,
                );
            } else {
                self.instance
                    .note_on(pad, f32::from(event.velocity), TOASTER_NEUTRAL_MIDI_NOTE);
            }
            return;
        }
        if let Some(0) = event.voice_id {
            self.instance.note_off(pad);
        } else if let Some(voice_id) = event.voice_id {
            self.instance.note_off_with_voice(pad, voice_id);
        } else if let Some(channel) = channel {
            self.instance.note_off_with_channel(pad, channel);
        } else {
            self.instance.note_off(pad);
        }
    }

    /// Render one run into the instrument's own buffers and sum them out.
    pub(in crate::scheduler::devices) fn render_run(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
    ) {
        let run = left.len();
        // The right pointer is derived after the render, never before: the
        // render takes a mutable reborrow of the instance and writes through
        // it, which under the aliasing model retires any pointer derived from
        // an earlier shared borrow of it. Derived afterwards, both pointers
        // stay valid until the next mutation of the instance.
        let rendered_left = self.instance.process(run as u32);
        let rendered_right = self.instance.get_right_ptr();
        // SAFETY: both pointers were derived after the render and name the
        // instrument's own output buffer — one allocation `ToasterInstance::new`
        // sizes at `(2 + 2 * TOASTER_PAD_COUNT)` channels of its private
        // 4096-frame capacity, which no method resizes. `process` returns that
        // buffer's base, which is the left channel, and `get_right_ptr` the
        // offset one capacity past it, so the two slices below start 4096 floats
        // apart while `run` is at most `TOASTER_RUN_FRAMES`, 128: each lies
        // inside the allocation, they do not overlap each other, and neither
        // aliases the callback's own `left`/`right`. `process` clamps its own
        // argument to that same capacity, so the frames it rendered are the
        // frames read here. Nothing mutates the instrument between the render
        // and this copy.
        let rendered_left = unsafe { std::slice::from_raw_parts(rendered_left, run) };
        // SAFETY: `rendered_right` is the right channel one 4096-frame capacity
        // past the left inside that same allocation, so `run <= 128` frames
        // from it stay inside it and overlap neither the left slice nor the
        // callback's buffers; nothing mutates the instrument before this copy.
        let rendered_right = unsafe { std::slice::from_raw_parts(rendered_right, run) };
        for (out, sample) in left.iter_mut().zip(rendered_left) {
            *out += *sample;
        }
        for (out, sample) in right.iter_mut().zip(rendered_right) {
            *out += *sample;
        }
    }

    /// Write one of the drum machine's own parameters by name.
    ///
    /// Two vocabularies meet at this door and they are told apart by shape. A
    /// `pad<N>_<name>` address is one pad's own parameter and reaches the pad it
    /// names ([`toaster_pad_key`]); a pad-shaped name that addresses no pad is
    /// dropped here, as the pad engine drops a name it does not have. Everything
    /// else is one of the kit's own names and reaches the instrument verbatim.
    ///
    /// [`TOASTER_DELAY_TIME`] is the one name whose unit differs between the two
    /// sides: a kit persists it in milliseconds and `StereoDelay::set_param`
    /// consumes seconds, so the worklet converts at its own door
    /// (`toEngineKitParamValue`) and this body converts at this one. Both a
    /// patch entry and a live write converge here, so the two cannot come to
    /// disagree about what a saved 250 means.
    ///
    /// Real-time safe: the name arrives inline in the command
    /// ([`BuiltinParamName`]), the pad address is read out of it by slicing, and
    /// the instrument resolves the rest by comparison, allocating nothing.
    pub(in crate::scheduler::devices) fn set_param(&mut self, name: &str, value: f32) {
        if let Some((pad, pad_key)) = toaster_pad_key(name) {
            self.instance.set_pad_param(pad, pad_key, value);
            return;
        }
        if name.starts_with(TOASTER_PAD_PREFIX) {
            return;
        }
        if name == TOASTER_DELAY_TIME {
            self.instance
                .set_param(name, value / MILLISECONDS_PER_SECOND);
            return;
        }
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
    /// [`BuiltinEffectType::patch_precedence`] under
    /// [`TOASTER_PATCH_PRECEDENCE`], so each pad's engine selection lands ahead
    /// of the engine parameters that selection would otherwise reset.
    pub(in crate::scheduler::devices) fn load_patch(&mut self, patch: &[(BuiltinParamName, f32)]) {
        for (name, value) in precedence_first(
            patch,
            BuiltinParamName::as_str,
            BuiltinEffectType::Toaster.patch_precedence(),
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
    /// delays nothing on the way out — no stage of `ToasterEngine` holds a head
    /// of its own — and the worklet declares no latency for its node either, so
    /// a hosted kit and a worklet kit sit at the same place in the arrangement.
    ///
    /// Declaring none is not the same as declaring zero, and this body declares
    /// none: [`PluginCore::declared_latency_frames`] answers `None` for it, on
    /// Grand Boule's arm, so no [`GraphCommand::SetEffectLatency`] follows its
    /// registration. There is no figure a later write could move, because
    /// nothing in the vocabulary reaches a latent stage.
    pub fn latency_samples(&self) -> u32 {
        0
    }
}

#[cfg(test)]
mod tests;
