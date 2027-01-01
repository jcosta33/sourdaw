//! Shared fixtures for the owning module.

// @generated-imports-begin
use std::num::NonZeroU32;

use daw_dsp::grand_boule::GrandBouleInstance;

use crate::midi::note_store::MidiNoteStore;
use crate::plugin_slot::MidiControlEvent;
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::instruments::grand_boule::constants::GrandBoulePreviewEvent;
use crate::scheduler::devices::instruments::grand_boule::constants::GRAND_BOULE_MAX_VOICES;
use crate::scheduler::devices::instruments::grand_boule::constants::GRAND_BOULE_RUN_FRAMES;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::TimelineTrack;
// @generated-imports-end

/// The rate every Grand Boule spec here renders at, which is the rate
/// [`Harness::new`] builds its scheduler at. A reference instance built at
/// any other rate renders a different piano, and the parity spec below
/// would be comparing two instruments.
pub(in crate::scheduler) const GRAND_BOULE_RATE: f32 = 48_000.0;

/// The MIDI velocity [`note_on`] stamps, which is what the hosted body
/// divides by [`MIDI_VELOCITY_FULL_SCALE`] before the instrument sees it.
pub(in crate::scheduler) const GRAND_BOULE_VELOCITY: u8 = 100;

/// The velocity fraction the instrument is handed for a note the fixtures
/// stamp.
///
/// The divisor is the MIDI 7-bit full-scale literal, spelled independently
/// of [`MIDI_VELOCITY_FULL_SCALE`] rather than reusing it: reusing the
/// production constant would make this oracle agree with the body by
/// construction and pass even if the body's own divisor drifted.
pub(in crate::scheduler) fn grand_boule_velocity() -> f32 {
    f32::from(GRAND_BOULE_VELOCITY) / 127.0
}

/// Place a Grand Boule generator on a track, the way the graph
/// places a built-in instrument: registered detached with its own note
/// store, then spliced at the head of the chain.
///
/// The track holds no clip, so every non-zero sample the master carries
/// came out of the instrument.
pub(in crate::scheduler) fn track_with_grand_boule(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
) {
    for command in [
        GraphCommand::AddTrack(TimelineTrack::new(track_id)),
        register_grand_boule(effect_id),
        insert_track_device(track_id, generator(effect_id), 0),
    ] {
        harness.send(command);
    }
}

pub(in crate::scheduler) fn register_grand_boule(effect_id: usize) -> GraphCommand {
    GraphCommand::AddDetachedEffect(
        effect_id,
        PluginCore::grand_boule_with_patch(GRAND_BOULE_RATE, &[]),
        Some(MidiNoteStore::new()),
    )
}

/// Render `runs` runs of a reference instance, calling `deliver` with the
/// run index before each one — the worklet's own driving of the
/// instrument, which hands it [`GRAND_BOULE_RUN_FRAMES`] at a time and
/// voices a framed message as soon as the block about to render holds its
/// frame.
pub(in crate::scheduler) fn render_grand_boule_reference(
    runs: usize,
    mut deliver: impl FnMut(usize, &mut GrandBouleInstance),
) -> (Vec<f32>, Vec<f32>) {
    let mut instance = GrandBouleInstance::new(GRAND_BOULE_RATE, GRAND_BOULE_MAX_VOICES);
    let mut left = Vec::with_capacity(runs * GRAND_BOULE_RUN_FRAMES);
    let mut right = Vec::with_capacity(runs * GRAND_BOULE_RUN_FRAMES);
    for run in 0..runs {
        deliver(run, &mut instance);
        let rendered_left = instance.process(GRAND_BOULE_RUN_FRAMES as u32);
        let rendered_right = instance.get_right_ptr();
        // SAFETY: `process` has just rendered `GRAND_BOULE_RUN_FRAMES`
        // frames into the instance's own pair of buffers, which are
        // `GRAND_BOULE_BLOCK_FRAMES` long — never shorter, as the spec
        // below pins — and are never resized.
        left.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_left, GRAND_BOULE_RUN_FRAMES)
        });
        // SAFETY: `rendered_right` names the separate right buffer of that
        // pair, rendered and sized exactly as the left one above.
        right.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_right, GRAND_BOULE_RUN_FRAMES)
        });
    }
    (left, right)
}

pub(in crate::scheduler) fn grand_boule_preview_attack(
    id: usize,
    strike: u32,
    note: u8,
) -> GraphCommand {
    GraphCommand::SendGrandBoulePreview(
        id,
        GrandBoulePreviewEvent::Attack {
            strike_id: NonZeroU32::new(strike).unwrap(),
            note,
            velocity: 0.6,
        },
    )
}

pub(in crate::scheduler) fn grand_boule_preview_release(id: usize, strike: u32) -> GraphCommand {
    GraphCommand::SendGrandBoulePreview(
        id,
        GrandBoulePreviewEvent::Release {
            strike_id: NonZeroU32::new(strike).unwrap(),
        },
    )
}

/// The three pedal controller numbers, spelled as the MIDI literals rather
/// than imported from the body's own constants: an oracle reading the
/// production numbers would agree with the body whichever controller it
/// decided to answer.
pub(in crate::scheduler) const CC_SUSTAIN: u8 = 64;

pub(in crate::scheduler) const CC_SOSTENUTO: u8 = 66;

pub(in crate::scheduler) const CC_UNA_CORDA: u8 = 67;

/// The two channel-mode messages a panic is made of, spelled as literals
/// for the same reason the three pedals above are.
pub(in crate::scheduler) const CC_PANIC_ALL_SOUND_OFF: u8 = 120;

pub(in crate::scheduler) const CC_PANIC_RESET_CONTROLLERS: u8 = 121;

/// Full scale on a 7-bit controller, and the divisor that turns one into
/// the `0..1` position the instrument takes — spelled here for the reason
/// [`grand_boule_velocity`] spells its own divisor.
pub(in crate::scheduler) const CONTROLLER_FULL_SCALE: f32 = 127.0;

/// The plugin id [`track_with_grand_boule`] registers in these specs.
pub(in crate::scheduler) const GRAND_BOULE_ID: usize = 7;

/// The track id those specs place it on.
pub(in crate::scheduler) const GRAND_BOULE_TRACK: usize = 1;

/// One live controller message for the instrument under test.
///
/// The channel is deliberately not the note's: a pedal belongs to the
/// instrument, so a body that narrowed a controller to a voice's channel
/// would drop these.
pub(in crate::scheduler) fn pedal(controller: u8, value: u8) -> GraphCommand {
    GraphCommand::SendMidiControl(
        GRAND_BOULE_ID,
        MidiControlEvent {
            controller,
            value,
            channel: 9,
        },
    )
}

/// The player letting a key on the instrument go, live.
pub(in crate::scheduler) fn grand_boule_release(note: u8) -> MidiNoteEvent {
    MidiNoteEvent {
        is_note_on: false,
        voice_id: None,
        ..note_on(note)
    }
}

/// Where the two single-pedal specs above read their tails: past the run
/// the pedal went down on and the key was let go, so the window holds
/// whatever that one pedal was doing rather than the release transient.
pub(in crate::scheduler) const SINGLE_PEDAL_TAIL: usize = 5 * SINGLE_PEDAL_CALLBACK_FRAMES;

/// The callback length those two specs render at.
pub(in crate::scheduler) const SINGLE_PEDAL_CALLBACK_FRAMES: usize = 256;

/// Render one pedal pressed alone, with the two single-pedal references to
/// judge it against.
///
/// One rendered `(left, right)` pair.
pub(in crate::scheduler) type StereoRender = (Vec<f32>, Vec<f32>);

/// Returns the hosted pair, the reference pair for `controller`'s own pedal,
/// and the reference pair for the other switch pedal. Both references run
/// the same programme and engage exactly one pedal, so the pair of them
/// separates CC66 from CC67 rather than a pedal from no pedal.
pub(in crate::scheduler) fn render_one_grand_boule_pedal(
    controller: u8,
) -> (StereoRender, StereoRender, StereoRender) {
    const CALLBACK: usize = SINGLE_PEDAL_CALLBACK_FRAMES;
    const CALLBACKS: usize = 16;
    const RUNS: usize = CALLBACK * CALLBACKS / GRAND_BOULE_RUN_FRAMES;
    const RUNS_PER_CALLBACK: usize = CALLBACK / GRAND_BOULE_RUN_FRAMES;
    const NOTE: u8 = 60;
    const PEDAL_CALLBACK: usize = 1;
    const PEDAL_RUN: usize = PEDAL_CALLBACK * RUNS_PER_CALLBACK;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    let hosted = render_master_at_callback_heads(
        &mut harness,
        CALLBACK,
        CALLBACKS,
        move |callback, harness| {
            if callback == PEDAL_CALLBACK {
                harness.send(pedal(controller, 127));
                harness.send(GraphCommand::SendMidiNote(
                    GRAND_BOULE_ID,
                    grand_boule_release(NOTE),
                ));
            }
        },
    );

    let reference = |sostenuto: bool| {
        render_grand_boule_reference(RUNS, move |run, instance| {
            if run == 0 {
                assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
            }
            if run == PEDAL_RUN {
                if sostenuto {
                    instance.set_sostenuto(true);
                } else {
                    instance.set_una_corda(true);
                }
                assert!(instance.push_note_off_on_channel(NOTE, 0, 0));
            }
        })
    };

    let sostenuto = reference(true);
    let una_corda = reference(false);
    if controller == CC_SOSTENUTO {
        (hosted, sostenuto, una_corda)
    } else {
        (hosted, una_corda, sostenuto)
    }
}
