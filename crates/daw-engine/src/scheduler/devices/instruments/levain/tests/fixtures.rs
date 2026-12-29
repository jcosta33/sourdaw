//! Shared fixtures for the owning module.

// @generated-imports-begin
use daw_dsp::levain::LevainInstance;

use crate::midi::note_store::MidiNoteStore;
use crate::plugin_slot::MidiControlEvent;
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::instruments::levain::LevainBody;
use crate::scheduler::devices::instruments::levain::LEVAIN_RUN_FRAMES;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
use crate::timeline::TimelineTrack;
// @generated-imports-end

/// The rate every Levain spec here builds its instance at, which is the
/// rate the fixture's sample is authored at. The sampler derives its
/// playback ratio from the two, so a reference instance built at another
/// rate plays the same sample at another pitch.
pub(in crate::scheduler) const LEVAIN_RATE: f32 = 48_000.0;

/// The voice ceiling the fixture's instances are built with, spelled
/// independently of [`LEVAIN_MAX_VOICES`] rather than reusing it: reusing
/// the production constant would make the reference agree with the body by
/// construction even if the body started building instances of its own.
pub(in crate::scheduler) const LEVAIN_SPEC_VOICES: u32 = 64;

/// The MIDI velocity every Levain fixture strikes with, and — because the
/// body passes velocity on the MIDI scale — the figure the reference
/// instance is struck with too.
pub(in crate::scheduler) const LEVAIN_SPEC_VELOCITY: u8 = 100;

/// The note the fixture's one zone is rooted at, and the note every spec
/// here plays: rooted and played at the same pitch, the sample comes back
/// at its authored rate, so a body that sounded the right zone at the wrong
/// ratio has nothing to hide behind.
pub(in crate::scheduler) const LEVAIN_SPEC_NOTE: u8 = 69;

/// Frames in the fixture's sample: one second at [`LEVAIN_RATE`], so it
/// outlasts every render below and no spec's tail is the sample running
/// out.
pub(in crate::scheduler) const LEVAIN_SPEC_SAMPLE_FRAMES: usize = 48_000;

/// The frames the parity specs render: twenty-four whole runs, so the tail
/// window below is a whole run of the render rather than a fragment.
pub(in crate::scheduler) const LEVAIN_PARITY_FRAMES: usize = LEVAIN_RUN_FRAMES * 24;

/// The frame the fixture's note is released at.
pub(in crate::scheduler) const LEVAIN_RELEASE_FRAME: u32 = 1500;

/// The run holding it, which is `1500 / LEVAIN_RUN_FRAMES`.
pub(in crate::scheduler) const LEVAIN_RELEASE_RUN: usize = 11;

/// The pan the fixture's one mic position is set to, hard enough off centre
/// that the two channels of a mono sample's render differ — which is what
/// lets an equality below refuse a body that read one channel twice.
pub(in crate::scheduler) const LEVAIN_SPEC_PAN: f32 = -0.8;

/// The pitch the fixture's unarticulated zone is authored at, and — rooted
/// at [`LEVAIN_SPEC_NOTE`] and played there — the pitch it comes back at.
pub(in crate::scheduler) const LEVAIN_SPEC_HERTZ: f32 = 440.0;

/// The pitch the fixture's articulated zone is authored at, a fifth above
/// the other, so a strike that resolved to the wrong zone comes back as a
/// different signal rather than as a scaled one.
pub(in crate::scheduler) const LEVAIN_SPEC_ARTICULATION_HERTZ: f32 = 660.0;

/// The articulation the fixture's second zone is tagged with, and the id
/// every articulated strike below carries. It is `pizzicato`'s id in the
/// project's own 28-name table, so the fixture numbers an articulation the
/// way a clip note does.
pub(in crate::scheduler) const LEVAIN_SPEC_ARTICULATION: u16 = 10;

/// The articulation count the fixture's zone map is built at. The tagged id
/// indexes that map, so a map built any shorter resolves no zone for it and
/// the instrument degrades the strike back to the articulation the channel
/// already stands on — which would make an articulated render equal to an
/// unarticulated one and every claim below vacuous.
pub(in crate::scheduler) const LEVAIN_SPEC_ARTICULATION_COUNT: u32 = LEVAIN_SPEC_ARTICULATION as u32 + 1;

/// The controller the gesture fixture moves. 11 is expression, which the
/// instrument carries as a gain on what it renders, so closing it is
/// audible in the render rather than only in state the instrument keeps to
/// itself.
pub(in crate::scheduler) const LEVAIN_SPEC_EXPRESSION_CC: u8 = 11;

/// One second of `hertz` at [`LEVAIN_RATE`], with a 5 ms linear fade at
/// each end.
///
/// The fades are what make the sample a usable oracle: a raw sine starting
/// at full amplitude clicks on every strike, and a click is broadband
/// enough to survive any filtering a stage might apply, so a comparison
/// against it would hold even for a body that lost the tone entirely.
pub(in crate::scheduler) fn levain_spec_sample(hertz: f32) -> Vec<f32> {
    /// 5 ms at [`LEVAIN_RATE`].
    const FADE_FRAMES: f32 = 240.0;

    (0..LEVAIN_SPEC_SAMPLE_FRAMES)
        .map(|frame| {
            let phase = std::f32::consts::TAU * hertz * frame as f32 / LEVAIN_RATE;
            let fade_in = (frame as f32 / FADE_FRAMES).min(1.0);
            let remaining = (LEVAIN_SPEC_SAMPLE_FRAMES - frame) as f32;
            let fade_out = (remaining / FADE_FRAMES).min(1.0);
            phase.sin() * fade_in * fade_out
        })
        .collect()
}

/// A sampler holding one committed bank: two mono zones covering the whole
/// keyboard and the whole velocity range, through one mic position panned
/// off centre.
///
/// The zones differ only in the articulation they are tagged with and the
/// pitch their sample is authored at — one untagged, one at
/// [`LEVAIN_SPEC_ARTICULATION`] — so which zone a strike resolved to is
/// readable in the render itself. A bank with one zone cannot tell an
/// articulated strike from a plain one: the instrument degrades an
/// articulation it holds no zone for back to the one the channel stands
/// on, and the two renders then agree whatever the body did with the id.
///
/// Two calls build two independent instances that render identically. The
/// bank is loaded into this instance alone — nothing here publishes or
/// attaches a shared bank — and every seeded stage of the engine draws
/// from a constant in its own config (`Rng::new(config.seed)`,
/// `crates/daw-dsp/src/levain/humanize.rs`), so the reference side of a
/// spec below is the body's instance built twice rather than an
/// approximation of it.
pub(in crate::scheduler) fn levain_instance() -> LevainInstance {
    let mut instance = LevainInstance::new(LEVAIN_RATE, LEVAIN_SPEC_VOICES);
    instance.begin_sample_bank("spec");
    let sample = instance
        .add_sample(
            levain_spec_sample(LEVAIN_SPEC_HERTZ),
            LEVAIN_SPEC_SAMPLE_FRAMES as u32,
            1,
            LEVAIN_RATE,
        )
        .expect("the staged bank takes the fixture's unarticulated sample");
    let articulated_sample = instance
        .add_sample(
            levain_spec_sample(LEVAIN_SPEC_ARTICULATION_HERTZ),
            LEVAIN_SPEC_SAMPLE_FRAMES as u32,
            1,
            LEVAIN_RATE,
        )
        .expect("the staged bank takes the fixture's articulated sample");
    instance.add_zone(
        0,
        sample,
        0,
        LEVAIN_SPEC_NOTE,
        0.0,
        0,
        127,
        0,
        127,
        0,
        1,
        0,
        false,
        0,
        0,
        0,
        0,
        0.0,
        0.0,
        0.0,
        1.0,
        0.05,
    );
    instance.add_zone(
        1,
        articulated_sample,
        LEVAIN_SPEC_ARTICULATION,
        LEVAIN_SPEC_NOTE,
        0.0,
        0,
        127,
        0,
        127,
        0,
        1,
        0,
        false,
        0,
        0,
        0,
        0,
        0.0,
        0.0,
        0.0,
        1.0,
        0.05,
    );
    assert!(
        instance.build_zone_map(LEVAIN_SPEC_ARTICULATION_COUNT, 1),
        "the fixture's zones do not build a zone map, so nothing below would sound"
    );
    assert!(
        instance.commit_sample_bank(),
        "the fixture's staged bank does not commit, so nothing below would sound"
    );
    // After the commit, which rebuilds the mic mixer at the bank's own mic
    // count and would otherwise drop this.
    instance.set_param("mic_0_pan", LEVAIN_SPEC_PAN);
    instance
}

/// One of the sampler's own parameter names, as the mapper resolves it.
pub(in crate::scheduler) fn levain_name(name: &str) -> BuiltinParamName {
    BuiltinParamName::parse(name).expect("the fixture spells a well-shaped parameter name")
}

/// The body [`PluginCore::levain_with_patch`] built around a loaded
/// instance, unwrapped so a spec can render through it directly.
pub(in crate::scheduler) fn levain_body(patch: &[(BuiltinParamName, f32)]) -> Box<LevainBody> {
    let PluginCore::Levain(body) = PluginCore::levain_with_patch(levain_instance(), patch)
    else {
        unreachable!("levain_with_patch builds the levain variant");
    };
    body
}

/// The plugin id [`track_with_levain`] registers in the hosted specs
/// below, and the track id it places the instrument on.
pub(in crate::scheduler) const LEVAIN_ID: usize = 7;

pub(in crate::scheduler) const LEVAIN_TRACK: usize = 1;

/// Place a Levain generator on a track, the way `commands/graph.rs` places
/// a built-in instrument: registered detached with its own note store,
/// then spliced at the head of the chain.
///
/// The instance carries the fixture's committed bank ([`levain_instance`]),
/// and the track holds no clip, so every non-zero sample the master
/// carries came out of the instrument.
pub(in crate::scheduler) fn track_with_levain(harness: &mut Harness, track_id: usize, effect_id: usize) {
    for command in [
        GraphCommand::AddTrack(TimelineTrack::new(track_id)),
        GraphCommand::AddDetachedEffect(
            effect_id,
            PluginCore::levain_with_patch(levain_instance(), &[]),
            Some(MidiNoteStore::new()),
        ),
        insert_track_device(track_id, generator(effect_id), 0),
    ] {
        harness.send(command);
    }
}

/// One live controller message for the hosted Levain.
///
/// The channel is deliberately not the note's: this instrument's
/// controller surface is per-instrument rather than per-channel
/// ([`LevainBody::control_change`]), so a body that narrowed a controller
/// to a voice's channel would drop this.
pub(in crate::scheduler) fn levain_control(controller: u8, value: u8) -> GraphCommand {
    GraphCommand::SendMidiControl(
        LEVAIN_ID,
        MidiControlEvent {
            controller,
            value,
            channel: 9,
        },
    )
}

/// A strike of `note` on `channel`, stamped for `frame`.
pub(in crate::scheduler) fn levain_hit(note: u8, channel: i16, frame: u32) -> MidiNoteEvent {
    let mut event = note_on(note);
    event.velocity = LEVAIN_SPEC_VELOCITY;
    event.channel = channel;
    event.frame_offset = frame;
    event
}

/// The release of `note` on `channel`, stamped for `frame`.
pub(in crate::scheduler) fn levain_release(note: u8, channel: i16, frame: u32) -> MidiNoteEvent {
    let mut event = levain_hit(note, channel, frame);
    event.is_note_on = false;
    event
}

/// `frames` rendered through `body` into silence, which is what a strip
/// carrying this generator and nothing else hands it.
pub(in crate::scheduler) fn levain_render(
    body: &mut LevainBody,
    frames: usize,
    events: &[MidiNoteEvent],
) -> (Vec<f32>, Vec<f32>) {
    let mut left = vec![0.0_f32; frames];
    let mut right = vec![0.0_f32; frames];
    body.process(&mut left, &mut right, frames, events);
    (left, right)
}

/// `frames` rendered by a bare [`LevainInstance`], driven the way the
/// worklet drives it: [`LEVAIN_RUN_FRAMES`] at a time, with `deliver`
/// called with the run index before each run renders.
///
/// The reference side of the specs below — the instrument is driven
/// directly here, so what they compare is the body's splitting, addressing
/// and summing against the instrument's own output rather than one body
/// against another.
pub(in crate::scheduler) fn render_levain_reference(
    frames: usize,
    mut deliver: impl FnMut(usize, &mut LevainInstance),
) -> (Vec<f32>, Vec<f32>) {
    let mut instance = levain_instance();
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    let mut rendered = 0;
    let mut run = 0;
    while rendered < frames {
        let run_frames = (frames - rendered).min(LEVAIN_RUN_FRAMES);
        deliver(run, &mut instance);
        let rendered_left = instance.process(run_frames as u32);
        let rendered_right = instance.get_right_ptr();
        // SAFETY: both pointers were derived after the render and name the
        // instrument's own channel buffers, which its constructor sizes at
        // `LEVAIN_BLOCK_FRAMES` and no method resizes; `run_frames` is
        // bounded by `LEVAIN_RUN_FRAMES`, well inside that. The two
        // buffers are separate allocations, so the reads alias nothing.
        // Nothing mutates the instrument between the render and these
        // reads.
        left.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_left, run_frames)
        });
        // SAFETY: `rendered_right` names the instrument's separate right
        // buffer, sized and bounded exactly as the left one above.
        right.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_right, run_frames)
        });
        rendered += run_frames;
        run += 1;
    }
    (left, right)
}

/// The loudest absolute sample in `samples`.
pub(in crate::scheduler) fn levain_peak(samples: &[f32]) -> f32 {
    samples
        .iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()))
}
