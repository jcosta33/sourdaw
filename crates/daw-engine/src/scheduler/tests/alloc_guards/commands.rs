//! Scheduler tests for this subject.

// @generated-imports-begin
use std::sync::atomic::AtomicUsize;
use std::sync::Arc;

use assert_no_alloc::assert_no_alloc;

use crate::midi::note_store::MidiNoteStore;
use crate::midi_fx::MidiFxParam;
use crate::midi_fx::MIDI_FX_CHAIN_CAPACITY;
use crate::pdc::CompensationDelay;
use crate::pdc::MAX_COMPENSATION_FRAMES;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::midi_fx_kind::MidiFxKind;
use crate::scheduler::tests::support::*;
use crate::timeline::AutomationTarget;
use crate::timeline::AutomationWrite;
use crate::timeline::ChainEntry;
use crate::timeline::ClipPlacement;
use crate::timeline::ClipPlayback;
use crate::timeline::DeviceKind;
use crate::timeline::PanLaw;
use crate::timeline::RetiredTimelineObject;
use crate::timeline::RouteTarget;
use crate::timeline::SendTap;
use crate::timeline::TimelineBus;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
use crate::timeline::TimelineVca;
// @generated-imports-end

#[test]
fn vca_render_and_commands_do_not_allocate() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    command_tx
        .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    command_tx
        .push(GraphCommand::AddTrack(TimelineTrack::new(2)))
        .unwrap();
    command_tx
        .push(GraphCommand::AddBus(TimelineBus::new(10)))
        .unwrap();
    command_tx
        .push(GraphCommand::AddSend {
            track_id: 1,
            bus_id: 10,
            tap: SendTap::PostFader,
            level: 0.5,
            delay: Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)),
        })
        .unwrap();
    command_tx
        .push(GraphCommand::AddClip(
            1,
            TimelineClip::new(
                1,
                vec![0.5; 256].into(),
                vec![0.5; 256].into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: 256,
                },
                ClipPlayback::at_gain(1.0),
            ),
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::AddClip(
            2,
            TimelineClip::new(
                2,
                vec![0.25; 256].into(),
                vec![0.25; 256].into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: 256,
                },
                ClipPlayback::at_gain(1.0),
            ),
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::SetTransportPlayback {
            is_playing: true,
            song_pos_seconds: 0.0,
        })
        .unwrap();
    scheduler.update_graph();

    // Queue VCA creation, assignment, active ramp, solo-safe, mute, solo,
    // unassign, and removal — then execute update_graph + process_block
    // strictly inside assert_no_alloc.
    command_tx
        .push(GraphCommand::AddVca(TimelineVca::with_state(
            100, 0.5, false, false,
        )))
        .unwrap();
    command_tx
        .push(GraphCommand::SetTrackVca(1, Some(100)))
        .unwrap();
    command_tx
        .push(GraphCommand::SetBusVca(10, Some(100)))
        .unwrap();
    command_tx
        .push(GraphCommand::SetTrackSoloSafe(2, true))
        .unwrap();
    command_tx
        .push(GraphCommand::AutomateParam {
            target: AutomationTarget::VcaGain(100),
            write: AutomationWrite::Append(crate::timeline::AutomationEvent {
                at_frame: 0,
                duration_frames: 64,
                value: 1.0,
                shape: crate::timeline::RampShape::Linear,
            }),
        })
        .unwrap();

    let mut left = [0.0f32; 64];
    let mut right = [0.0f32; 64];
    assert_no_alloc(|| {
        scheduler.update_graph();
        scheduler.process_block(&mut left, &mut right, 64);
    });
    assert!(
        left.iter().any(|sample| sample.abs() > 0.1),
        "guarded VCA render must produce audible output"
    );

    // Dynamic mute/solo/gain/solo-safe on the audio thread — render an
    // intermediate block while muted & soloed so those paths execute
    // inside `assert_no_alloc`, then unassign and remove.
    command_tx
        .push(GraphCommand::SetVcaMute(100, true))
        .unwrap();
    command_tx
        .push(GraphCommand::SetVcaSolo(100, true))
        .unwrap();
    command_tx
        .push(GraphCommand::SetTrackSolo(2, false))
        .unwrap();
    command_tx.push(GraphCommand::SetBusSolo(10, true)).unwrap();
    command_tx
        .push(GraphCommand::SetBusSoloSafe(10, false))
        .unwrap();
    command_tx
        .push(GraphCommand::SetVcaGain(100, 0.75))
        .unwrap();

    assert_no_alloc(|| {
        scheduler.update_graph();
        scheduler.process_block(&mut left, &mut right, 64);
    });
    assert!(
        left.iter().any(|sample| sample.abs() > 0.1),
        "solo-safe track 2 keeps muted/soloed VCA block audible"
    );

    command_tx.push(GraphCommand::SetTrackVca(1, None)).unwrap();
    command_tx.push(GraphCommand::SetBusVca(10, None)).unwrap();
    command_tx.push(GraphCommand::RemoveVca(100)).unwrap();

    assert_no_alloc(|| {
        scheduler.update_graph();
        scheduler.process_block(&mut left, &mut right, 64);
    });
    assert!(
        left.iter().any(|sample| sample.abs() > 0.1),
        "post-unassign/remove render must remain audible"
    );
}

/// The transport maps and the loop seam are per-block work, so they
/// are guarded on the render path rather than only on the apply path:
/// installing a map must swap a box built control-side, and rendering
/// across a seam must resolve the map and split the callback without
/// touching the allocator. A map lookup that walked its segments, or a
/// seam split that collected its spans, would fail here.
#[test]
fn transport_maps_and_the_loop_seam_render_without_allocating() {
    use crate::transport_map::{
        LoopRegion, TempoMap, TempoSegment, TimeSignatureMap, TransportMaps,
    };

    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    let maps = Box::new(TransportMaps {
        tempo: TempoMap::new(
            &[
                TempoSegment {
                    start_frame: 0,
                    beats_per_minute: 120.0,
                },
                TempoSegment {
                    start_frame: 600,
                    beats_per_minute: 240.0,
                },
            ],
            48_000.0,
        )
        .expect("the guard's map is well formed"),
        time_signature: TimeSignatureMap::flat(4, 4).expect("4/4 is well formed"),
        sample_rate: 48_000.0,
    });
    command_tx
        .push(GraphCommand::SetTransportMaps(maps))
        .unwrap();
    command_tx
        .push(GraphCommand::SetLoopRegion(LoopRegion {
            enabled: true,
            start_frame: 0,
            end_frame: 512,
        }))
        .unwrap();
    command_tx
        .push(GraphCommand::SetTransportPlayback {
            is_playing: true,
            song_pos_seconds: 0.0,
        })
        .unwrap();

    assert_no_alloc(|| {
        scheduler.update_graph();
    });

    // Long enough to cross the seam twice and the tempo change once.
    let mut left = [0.0; 1_024];
    let mut right = [0.0; 1_024];
    assert_no_alloc(|| {
        scheduler.process_block(&mut left, &mut right, 1_024);
    });
    assert_eq!(scheduler.transport_position().loop_wraps, 2);

    // Replacing an installed pair frees nothing on the callback: the
    // box it displaces leaves over the retirement ring.
    let replacement = Box::new(TransportMaps {
        tempo: TempoMap::flat(90.0, 48_000.0).expect("a flat map is well formed"),
        time_signature: TimeSignatureMap::flat(3, 4).expect("3/4 is well formed"),
        sample_rate: 48_000.0,
    });
    command_tx
        .push(GraphCommand::SetTransportMaps(replacement))
        .unwrap();
    assert_no_alloc(|| {
        scheduler.update_graph();
    });
    assert!(retired_rx.pop().is_ok());
}

#[test]
fn add_plugin_and_add_hosted_plugin_apply_without_allocating() {
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    command_tx
        .push(GraphCommand::AddPlugin(
            41,
            Box::new(FakeNativePlugin { value: 0.25 }),
            None,
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::AddHostedPlugin(
            42,
            Box::new(FakeNativePlugin { value: 0.25 }),
            MidiNoteStore::new(),
        ))
        .unwrap();

    assert_no_alloc(|| {
        scheduler.update_graph();
    });

    assert_eq!(scheduler.effects.len(), 2);
    assert_eq!(scheduler.effects[1].placement, EffectPlacement::Detached);

    // The already-repaired arms stay guarded: a collision refusal
    // hands its carried plugin off allocation-free.
    command_tx
        .push(GraphCommand::AddPlugin(
            41,
            Box::new(FakeNativePlugin { value: 0.25 }),
            None,
        ))
        .unwrap();
    assert_no_alloc(|| {
        scheduler.update_graph();
    });

    assert_eq!(
        scheduler.effects.len(),
        2,
        "the refused plugin must not insert a second entry"
    );
    assert_eq!(
        scheduler
            .midi_rt_diagnostics
            .snapshot()
            .effect_id_collisions,
        1
    );
    let retired = retired_rx
        .pop()
        .expect("the refused plugin must be handed off");
    assert!(retired.effect.is_some());
}

/// The whole MIDI FX vocabulary applies without allocator contact:
/// the add moves the control-side-built instance into a reserved
/// slot, the param set carries a `Copy` address, and the removal
/// hands its instance to the retirement ring instead of dropping it.
#[test]
fn midi_fx_adds_param_sets_and_removals_apply_without_allocating() {
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    command_tx
        .push(GraphCommand::AddPlugin(
            7,
            Box::new(MidiRecordingPlugin {
                received_event_count: Arc::new(AtomicUsize::new(0)),
                received_channel_sum: Arc::new(AtomicUsize::new(0)),
            }),
            None,
        ))
        .unwrap();
    // Built control-side: these boxes are the allocations that must
    // stay off the callback, so they stay outside the guard.
    command_tx
        .push(GraphCommand::AddMidiFx(
            7,
            MidiFxKind::VelocityScaler.build(),
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::AddMidiFx(7, MidiFxKind::Arpeggiator.build()))
        .unwrap();
    command_tx
        .push(GraphCommand::SetMidiFxParam(
            7,
            0,
            MidiFxParam::VelocityScale,
            0.5,
        ))
        .unwrap();
    command_tx.push(GraphCommand::RemoveMidiFx(7, 1)).unwrap();

    assert_no_alloc(|| {
        scheduler.update_graph();
    });

    // The guarded drain did real work: one instance stayed installed
    // at its slot, the other left over the retirement ring.
    assert_eq!(scheduler.effects[0].midi_fx.len(), 1);
    let retired = retired_rx
        .pop()
        .expect("the removed instance must be handed off");
    assert!(retired.midi_fx.is_some());
}

/// Both ways an `AddMidiFx` can be refused arrive holding the carried
/// instance, so each must hand it off rather than drop it — the box's
/// free is exactly the deadline traffic the refusal exists to avoid.
#[test]
fn refused_midi_fx_adds_hand_the_carried_instance_off_without_allocating() {
    // Unknown effect id: the arm owns the box, and refusing by
    // dropping it would free it on the callback.
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    command_tx
        .push(GraphCommand::AddMidiFx(
            999,
            MidiFxKind::Arpeggiator.build(),
        ))
        .unwrap();
    assert_no_alloc(|| {
        scheduler.update_graph();
    });
    assert!(scheduler.effects.is_empty());
    let retired = retired_rx
        .pop()
        .expect("the carried instance must be handed off");
    assert!(retired.midi_fx.is_some());

    // Full chain: every slot is filled outside the guard, so the one
    // inside it can only be refused — counted, and retired.
    command_tx
        .push(GraphCommand::AddPlugin(
            7,
            Box::new(FakeNativePlugin { value: 0.0 }),
            None,
        ))
        .unwrap();
    for _ in 0..MIDI_FX_CHAIN_CAPACITY {
        command_tx
            .push(GraphCommand::AddMidiFx(
                7,
                MidiFxKind::VelocityScaler.build(),
            ))
            .unwrap();
    }
    scheduler.update_graph();
    command_tx
        .push(GraphCommand::AddMidiFx(7, MidiFxKind::Arpeggiator.build()))
        .unwrap();

    assert_no_alloc(|| {
        scheduler.update_graph();
    });

    assert_eq!(scheduler.effects[0].midi_fx.len(), MIDI_FX_CHAIN_CAPACITY);
    assert_eq!(scheduler.timeline().diagnostics().capacity_refusals, 1);
    let retired = retired_rx
        .pop()
        .expect("the refused instance must be handed off");
    assert!(retired.midi_fx.is_some());
}

/// A generator's splice carries the line that holds it to the depth of
/// its strip's input, and a ceiling-sized ring is the whole of that
/// line's heap. Building one on the callback is the allocation the
/// audio thread may not perform, and a refused splice freeing one is the
/// matching free — so both arms run under the guard.
#[test]
fn a_generator_insert_applies_without_allocating() {
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    let entry = ChainEntry {
        effect_id: 7,
        kind: DeviceKind::Generator,
    };
    // Built control-side: the strip, the instrument and the two lines
    // are the allocations this guard exists to keep off the callback.
    command_tx
        .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    command_tx
        .push(GraphCommand::AddHostedPlugin(
            7,
            Box::new(FakeNativePlugin { value: 0.25 }),
            MidiNoteStore::new(),
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::InsertTrackDevice {
            track_id: 1,
            entry,
            index: 0,
            hold: entry.input_hold(),
        })
        .unwrap();
    // A second splice naming a strip the graph does not hold: refused,
    // and its line has to leave rather than be dropped here.
    command_tx
        .push(GraphCommand::InsertTrackDevice {
            track_id: 2,
            entry,
            index: 0,
            hold: entry.input_hold(),
        })
        .unwrap();

    assert_no_alloc(|| {
        scheduler.update_graph();
    });

    // The guarded drain did real work: the accepted splice installed
    // its line on the placed device, and the refused one handed its
    // own back.
    assert_eq!(scheduler.effects[0].placement, EffectPlacement::Track(1));
    assert!(scheduler.effects[0].input_hold.is_some());
    let retired = retired_rx
        .pop()
        .expect("the refused splice must hand its line off");
    assert!(matches!(
        &retired.timeline_object,
        Some(RetiredTimelineObject::Delay { _delay: _ })
    ));
}

/// A bus send's whole life on the callback: the accepted add, the
/// cycle refusal handing its line back, the compensation pass both
/// dirty, a callback rendering both buses, and the removal handing its
/// line off. The line is the one heap object a send owns, so it is
/// built control-side and must leave over the retirement ring rather
/// than be freed here.
#[test]
fn a_bus_send_applies_renders_and_retires_without_allocating() {
    let (mut command_tx, mut scheduler, mut retired_rx) = create_scheduler();
    let send_line = || Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES));
    for command in [
        GraphCommand::AddTrack(TimelineTrack::new(1)),
        GraphCommand::AddBus(TimelineBus::new(50)),
        GraphCommand::AddBus(TimelineBus::new(51)),
        GraphCommand::SetTrackOutput(1, RouteTarget::Bus(50)),
    ] {
        command_tx.push(command).unwrap();
    }
    scheduler.update_graph();

    command_tx
        .push(GraphCommand::AddBusSend {
            source_bus_id: 50,
            bus_id: 51,
            tap: SendTap::PreFader,
            level: 0.5,
            delay: send_line(),
        })
        .unwrap();
    // The return path closes a loop: refused, and its line must leave.
    command_tx
        .push(GraphCommand::AddBusSend {
            source_bus_id: 51,
            bus_id: 50,
            tap: SendTap::PostFader,
            level: 0.5,
            delay: send_line(),
        })
        .unwrap();
    let mut left = vec![0.0; 64];
    let mut right = vec![0.0; 64];
    assert_no_alloc(|| {
        scheduler.update_graph();
        scheduler.process_block(&mut left, &mut right, 64);
    });
    assert_eq!(
        scheduler.timeline().bus_send_tap(50, 51),
        Some(SendTap::PreFader)
    );
    assert!(matches!(
        &retired_rx
            .pop()
            .expect("the refused send must hand its line off")
            .timeline_object,
        Some(RetiredTimelineObject::Delay { _delay: _ })
    ));

    command_tx
        .push(GraphCommand::RemoveBusSend {
            source_bus_id: 50,
            bus_id: 51,
        })
        .unwrap();
    assert_no_alloc(|| {
        scheduler.update_graph();
    });
    assert_eq!(scheduler.timeline().bus_send_tap(50, 51), None);
    assert!(matches!(
        &retired_rx
            .pop()
            .expect("the removed send must hand its line off")
            .timeline_object,
        Some(RetiredTimelineObject::Delay { _delay: _ })
    ));
}

#[test]
fn pan_law_smoothing_and_bypass_do_not_allocate_on_callback() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    command_tx
        .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    command_tx
        .push(GraphCommand::AddTrack(TimelineTrack::new(2)))
        .unwrap();
    command_tx
        .push(GraphCommand::AddBus(TimelineBus::new(10)))
        .unwrap();
    command_tx
        .push(GraphCommand::SetTrackOutput(1, RouteTarget::Bus(10)))
        .unwrap();
    command_tx
        .push(GraphCommand::AddClip(
            1,
            TimelineClip::new(
                1,
                vec![0.5; 256].into(),
                vec![0.0; 256].into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: 256,
                },
                ClipPlayback::at_gain(1.0),
            ),
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::AddClip(
            2,
            TimelineClip::new(
                2,
                vec![0.0; 256].into(),
                vec![0.5; 256].into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: 256,
                },
                ClipPlayback::at_gain(1.0),
            ),
        ))
        .unwrap();
    command_tx
        .push(GraphCommand::SetTransportPlayback {
            is_playing: true,
            song_pos_seconds: 0.0,
        })
        .unwrap();
    scheduler.update_graph();

    command_tx
        .push(GraphCommand::SetPanLaw {
            pan_law: PanLaw::Minus6Db,
            smoothing: Some(0.005),
        })
        .unwrap();
    command_tx
        .push(GraphCommand::SetTrackPanLawBypass(2, true))
        .unwrap();

    let mut left = vec![0.0; 64];
    let mut right = vec![0.0; 64];
    assert_no_alloc(|| {
        scheduler.update_graph();
        scheduler.process_block(&mut left, &mut right, 64);
    });

    assert!(
        left.iter().any(|&sample| sample != 0.0),
        "left must render non-silent compensated audio"
    );
    assert!(
        left[63] < left[0],
        "left channel (track 1 -> bus 10) must glide down under -6 dB pan law"
    );
    assert!(
        right.iter().all(|&sample| sample == 0.5),
        "right channel (bypassed track 2) must stay at exact unity 0.5"
    );
}

#[test]
fn direct_output_mute_and_send_solo_gate_commands_do_not_allocate() {
    let (mut command_tx, mut scheduler, _retired_rx) = create_scheduler();
    for command in [
        GraphCommand::AddTrack(TimelineTrack::new(1)),
        GraphCommand::AddBus(TimelineBus::new(10)),
        GraphCommand::AddBus(TimelineBus::new(20)),
        GraphCommand::AddSend {
            track_id: 1,
            bus_id: 10,
            tap: SendTap::PostFader,
            level: 0.5,
            delay: Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)),
        },
        GraphCommand::AddBusSend {
            source_bus_id: 10,
            bus_id: 20,
            tap: SendTap::PostFader,
            level: 0.5,
            delay: Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)),
        },
        GraphCommand::AddClip(
            1,
            TimelineClip::new(
                1,
                vec![0.5; 512].into(),
                vec![0.5; 512].into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: 512,
                },
                ClipPlayback::at_gain(1.0),
            ),
        ),
        GraphCommand::SetTransportPlayback {
            is_playing: true,
            song_pos_seconds: 0.0,
        },
    ] {
        command_tx.push(command).unwrap();
    }
    scheduler.update_graph();

    let mut left = [0.0f32; 64];
    let mut right = [0.0f32; 64];
    scheduler.process_block(&mut left, &mut right, 64);
    assert!(
        left.iter().any(|sample| sample.abs() > 0.1),
        "baseline graph must be audibly rendering before guarded gate toggles"
    );

    command_tx
        .push(GraphCommand::SetTrackDirectOutputMute(1, true))
        .unwrap();
    command_tx
        .push(GraphCommand::SetBusDirectOutputMute(10, true))
        .unwrap();
    command_tx
        .push(GraphCommand::SetSendSoloGate {
            track_id: 1,
            bus_id: 10,
            gated: true,
            settled: false,
        })
        .unwrap();
    command_tx
        .push(GraphCommand::SetBusSendSoloGate {
            source_bus_id: 10,
            bus_id: 20,
            gated: true,
            settled: false,
        })
        .unwrap();

    assert_no_alloc(|| {
        scheduler.update_graph();
        scheduler.process_block(&mut left, &mut right, 64);
    });
    assert!(
        left.iter().any(|sample| sample.abs() > 0.1),
        "gliding gate block must remain audible on its opening edge"
    );
    assert!(scheduler
        .timeline()
        .track(1)
        .expect("track 1")
        .is_direct_output_muted());
    assert!(scheduler
        .timeline()
        .bus(10)
        .expect("bus 10")
        .is_direct_output_muted());
    assert_eq!(scheduler.timeline().send_is_solo_gated(1, 10), Some(true));
    assert_eq!(
        scheduler.timeline().bus_send_is_solo_gated(10, 20),
        Some(true)
    );

    command_tx
        .push(GraphCommand::SetTrackDirectOutputMute(1, false))
        .unwrap();
    command_tx
        .push(GraphCommand::SetBusDirectOutputMute(10, false))
        .unwrap();
    command_tx
        .push(GraphCommand::SetSendSoloGate {
            track_id: 1,
            bus_id: 10,
            gated: false,
            settled: true,
        })
        .unwrap();
    command_tx
        .push(GraphCommand::SetBusSendSoloGate {
            source_bus_id: 10,
            bus_id: 20,
            gated: false,
            settled: true,
        })
        .unwrap();

    assert_no_alloc(|| {
        scheduler.update_graph();
        scheduler.process_block(&mut left, &mut right, 64);
    });
    assert!(
        left.iter().any(|sample| sample.abs() > 0.1),
        "reopened graph must remain audible"
    );
    assert!(!scheduler
        .timeline()
        .track(1)
        .expect("track 1")
        .is_direct_output_muted());
    assert!(!scheduler
        .timeline()
        .bus(10)
        .expect("bus 10")
        .is_direct_output_muted());
    assert_eq!(scheduler.timeline().send_is_solo_gated(1, 10), Some(false));
    assert_eq!(
        scheduler.timeline().bus_send_is_solo_gated(10, 20),
        Some(false)
    );
}
