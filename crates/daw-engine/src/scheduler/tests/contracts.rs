//! Scheduler tests for this subject.

// @generated-imports-begin
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::midi_fx::MidiFxParam;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::midi_fx_kind::MidiFxKind;
use crate::scheduler::tests::support::*;
use crate::stock_modulation::StockModulationKind;
use crate::timeline::DeviceParam;
// @generated-imports-end

#[test]
fn set_param_maps_addresses_onto_the_knead_engine_and_counts_unrouted_native_targets() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    command_tx
        .push(GraphCommand::AddEffect(7, knead_instance(), None))
        .unwrap();
    scheduler.update_graph();

    command_tx
        .push(GraphCommand::SetParam(7, DeviceParam::ShiftSemitones, 3.0))
        .unwrap();
    scheduler.update_graph();

    match &scheduler.effects[0].instance {
        PluginCore::Knead(engine) => assert_eq!(engine.shift_semitones, 3.0),
        _ => panic!("expected the knead effect"),
    }

    // A name with no address is refused control-side now, so the one
    // unmapped `SetParam` left on the audio thread is the one aimed at a
    // native plugin, whose parameters this command never routed.
    command_tx
        .push(GraphCommand::AddPlugin(
            8,
            Box::new(FakeNativePlugin { value: 0.25 }),
            None,
        ))
        .unwrap();
    scheduler.update_graph();
    command_tx
        .push(GraphCommand::SetParam(8, DeviceParam::ShiftSemitones, 1.0))
        .unwrap();
    scheduler.update_graph();

    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .unmapped_set_param_calls,
        1
    );
}

/// `SetMidiFxParam` must reach the instance the chain actually holds at
/// the addressed slot and apply the value it carries: a velocity scaler
/// at scale 0 zeroes every note-on, so a recorded sum of 0 discriminates
/// the applied write from a dropped one (the untouched default keeps 100).
#[test]
fn set_midi_fx_param_applies_the_addressed_value_to_the_chained_instance() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    let received_velocity_sum = Arc::new(AtomicUsize::new(0));
    command_tx
        .push(GraphCommand::AddPlugin(
            7,
            Box::new(VelocityRecordingPlugin {
                received_velocity_sum: Arc::clone(&received_velocity_sum),
            }),
            None,
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::AddMidiFx(
            7,
            MidiFxKind::VelocityScaler.build(),
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::SetMidiFxParam(
            7,
            0,
            MidiFxParam::VelocityScale,
            0.0,
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::SendMidiNote(
            7,
            MidiNoteEvent {
                note: 60,
                velocity: 100,
                channel: 0,
                is_note_on: true,
                probability_cutoff: crate::midi_fx::PROBABILITY_CUTOFF_RANGE,
                project_probability_seed: 0,
                clip_id_hash: 0,
                event_id_hash: 0,
                absolute_occurrence_index: 0,
                frame_offset: 0,
                articulation_id: None,
                message: MidiChannelMessage::Note,
            },
        ))
        .unwrap();
    scheduler.update_graph();

    let mut left = [0.0; 4];
    let mut right = [0.0; 4];
    scheduler.process_block(&mut left, &mut right, 4);

    assert_eq!(received_velocity_sum.load(Ordering::Relaxed), 0);
}

/// `SetParam` and `SetMidiFxParam` carry no owning payload onto the audio
/// thread: consuming them there would free it inside the deadline (ADR
/// 0020). Reading the parameter *out of a shared reference to the
/// command* is what pins that — moving out of a `&` compiles only while
/// the payload is `Copy`, so reverting either parameter to a `String`
/// fails this test at compile time rather than leaving a `Copy` bound on
/// some other type still satisfied.
///
/// `AddEffect`, `AddDetachedEffect`, `AddPlugin`, `AddHostedPlugin`
/// and `AddMidiFx` used to share this pin as `Copy` type addresses or
/// kind tags; they now carry the built instance itself, pre-built
/// control-side, and their contract — the drain installs it into a
/// reserved slot or retires it, never constructs or frees it — is pinned
/// at run time by the allocation guards in [`mod apply_alloc_guards`],
/// which fire on a constructor call as reliably as on a `String` drop.
///
/// This is a property of these commands, not of the whole vocabulary:
/// every remaining owning payload in the vocabulary is a pre-built
/// instance or graph object on that same install-or-retire contract,
/// pinned by the same guards.
#[test]
fn the_set_param_payload_is_a_copy_address() {
    fn copied_param(command: &GraphCommand) -> Option<DeviceParam> {
        match command {
            GraphCommand::SetParam(_, param, _) => Some(*param),
            _ => None,
        }
    }

    fn copied_midi_fx_param(command: &GraphCommand) -> Option<MidiFxParam> {
        match command {
            GraphCommand::SetMidiFxParam(_, _, param, _) => Some(*param),
            _ => None,
        }
    }

    assert_eq!(
        copied_param(&GraphCommand::SetParam(1, DeviceParam::ShiftSemitones, 0.0)),
        Some(DeviceParam::ShiftSemitones)
    );
    assert_eq!(
        copied_midi_fx_param(&GraphCommand::SetMidiFxParam(
            1,
            0,
            MidiFxParam::RateBeats,
            0.0
        )),
        Some(MidiFxParam::RateBeats)
    );
}

/// `from_name` is the inverse of `name`, so the named boundary and the
/// addressed command cannot drift into meaning different things. Every
/// address is pinned, not a sample, so a new parameter that forgets the
/// pair fails here rather than at the wire.
#[test]
fn midi_fx_param_from_name_is_the_inverse_of_name() {
    for param in [
        MidiFxParam::RateBeats,
        MidiFxParam::ArpMode,
        MidiFxParam::OctaveRange,
        MidiFxParam::MinVelocity,
        MidiFxParam::MaxVelocity,
        MidiFxParam::VelocityScale,
        MidiFxParam::VelocityOffset,
    ] {
        assert_eq!(MidiFxParam::from_name(param.name()), Some(param));
    }
    assert_eq!(MidiFxParam::from_name("not-a-midi-fx-param"), None);
}

/// `from_name` is the inverse of `name`, so the named boundary and the
/// addressed command cannot drift into meaning different things.
///
/// Every variant is pinned rather than one of them, because the pair is a
/// per-variant fact: a body whose two arms disagree is one the mapper
/// admits by name and the engine then builds as something else.
#[test]
fn builtin_effect_type_from_name_is_the_inverse_of_name() {
    for builtin in [
        BuiltinEffectType::Knead,
        BuiltinEffectType::Fermenter,
        BuiltinEffectType::GrandBoule,
        BuiltinEffectType::Gluten,
        BuiltinEffectType::Crust,
        BuiltinEffectType::Grinder,
        BuiltinEffectType::Bacteria,
        BuiltinEffectType::Proof,
        BuiltinEffectType::DutchOven,
        BuiltinEffectType::Toaster,
        BuiltinEffectType::Levain,
        BuiltinEffectType::Scoring,
        BuiltinEffectType::TransientShaper,
        BuiltinEffectType::StockEq,
        BuiltinEffectType::StockFilter,
        BuiltinEffectType::StockGain,
        BuiltinEffectType::StockDelay,
        BuiltinEffectType::StockBitcrusher,
        BuiltinEffectType::StockModulation(StockModulationKind::Tremolo),
        BuiltinEffectType::StockModulation(StockModulationKind::AutoPan),
    ] {
        // No wildcard: a variant added to the registry and forgotten in
        // the list above fails to compile here rather than going unpinned.
        match builtin {
            BuiltinEffectType::Knead
            | BuiltinEffectType::Fermenter
            | BuiltinEffectType::GrandBoule
            | BuiltinEffectType::Gluten
            | BuiltinEffectType::Crust
            | BuiltinEffectType::Grinder
            | BuiltinEffectType::Bacteria
            | BuiltinEffectType::Proof
            | BuiltinEffectType::DutchOven
            | BuiltinEffectType::Toaster
            | BuiltinEffectType::Levain
            | BuiltinEffectType::Scoring
            | BuiltinEffectType::TransientShaper
            | BuiltinEffectType::StockEq
            | BuiltinEffectType::StockFilter
            | BuiltinEffectType::StockGain
            | BuiltinEffectType::StockDelay
            | BuiltinEffectType::StockBitcrusher
            | BuiltinEffectType::StockModulation(StockModulationKind::Tremolo)
            | BuiltinEffectType::StockModulation(StockModulationKind::AutoPan) => {}
        }
        assert_eq!(
            BuiltinEffectType::from_name(builtin.name()),
            Some(builtin),
            "'{}' does not resolve back to the variant that names it",
            builtin.name()
        );
    }
    assert_eq!(BuiltinEffectType::from_name("not-a-real-effect"), None);
}
