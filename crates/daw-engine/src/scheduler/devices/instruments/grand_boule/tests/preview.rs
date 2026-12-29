//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::plugin_slot::MidiControlEvent;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::instruments::grand_boule::constants::GRAND_BOULE_RUN_FRAMES;
use crate::scheduler::tests::support::*;
use crate::timeline::TimelineTrack;
// @generated-imports-end

use super::*;

#[test]
fn grand_boule_preview_and_midi_c4_release_independently_in_both_orders() {
    const ID: usize = 7;
    const STRIKE: u32 = 1;
    const C4: u8 = 60;
    const F5: u8 = 77;
    const RUN: usize = GRAND_BOULE_RUN_FRAMES;
    const BLOCKS: usize = 24;

    for preview_first in [true, false] {
        let mut harness = Harness::new(32);
        track_with_grand_boule(&mut harness, 1, ID);
        let midi_release = if preview_first { 12 } else { 4 };
        let preview_release = if preview_first { 4 } else { 12 };
        let actual =
            render_master_at_callback_heads(&mut harness, RUN, BLOCKS, |block, graph| {
                match block {
                    0 => {
                        graph.send_in_one_drain([
                            GraphCommand::SendMidiNote(ID, note_on(C4)),
                            GraphCommand::SendMidiNote(ID, note_on(F5)),
                        ]);
                    }
                    2 => {
                        graph.send(grand_boule_preview_attack(ID, STRIKE, C4));
                    }
                    block if block == preview_release => {
                        graph.send(grand_boule_preview_release(ID, STRIKE));
                    }
                    block if block == midi_release => {
                        graph.send(GraphCommand::SendMidiNote(ID, grand_boule_release(C4)));
                    }
                    _ => {}
                }
            });
        let expected = render_grand_boule_reference(BLOCKS, |block, piano| match block {
            0 => {
                assert!(piano.push_note_on(C4, grand_boule_velocity(), 0, 0));
                assert!(piano.push_note_on(F5, grand_boule_velocity(), 0, 0));
            }
            2 => assert!(piano.push_preview_note_on(STRIKE, C4, 0.6, 0)),
            block if block == preview_release => {
                assert!(piano.push_preview_note_off(STRIKE, 0));
            }
            block if block == midi_release => {
                assert!(piano.push_note_off_on_channel(C4, 0, 0));
            }
            _ => {}
        });

        assert!(expected.0[12 * RUN..].iter().any(|sample| *sample != 0.0));
        assert_eq!(actual, expected, "preview releases first: {preview_first}");
    }
}

#[test]
fn grand_boule_preview_retired_target_and_strike_cannot_touch_its_replacement() {
    const RETIRED_ID: usize = 7;
    const CURRENT_ID: usize = 8;
    const RETIRED_STRIKE: u32 = 1;
    const CURRENT_STRIKE: u32 = 2;
    const RUN: usize = GRAND_BOULE_RUN_FRAMES;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, 1, RETIRED_ID);
    harness.send(grand_boule_preview_attack(RETIRED_ID, RETIRED_STRIKE, 60));
    assert!(harness.render(RUN).0.iter().any(|sample| *sample != 0.0));
    harness.send_in_one_drain([
        GraphCommand::RemoveTrackDeviceRetired {
            track_id: 1,
            effect_id: RETIRED_ID,
        },
        register_grand_boule(CURRENT_ID),
        insert_track_device(1, generator(CURRENT_ID), 0),
    ]);

    let actual =
        render_master_at_callback_heads(&mut harness, RUN, 8, |block, graph| match block {
            0 => {
                graph.send(grand_boule_preview_attack(CURRENT_ID, CURRENT_STRIKE, 60));
            }
            2 => {
                graph.send_in_one_drain([
                    grand_boule_preview_attack(RETIRED_ID, 3, 77),
                    grand_boule_preview_release(RETIRED_ID, CURRENT_STRIKE),
                    grand_boule_preview_release(CURRENT_ID, RETIRED_STRIKE),
                ]);
            }
            4 => {
                graph.send(grand_boule_preview_release(CURRENT_ID, CURRENT_STRIKE));
            }
            _ => {}
        });
    let expected = render_grand_boule_reference(8, |block, piano| match block {
        0 => assert!(piano.push_preview_note_on(CURRENT_STRIKE, 60, 0.6, 0)),
        4 => assert!(piano.push_preview_note_off(CURRENT_STRIKE, 0)),
        _ => {}
    });

    assert_eq!(actual, expected);
}

#[test]
fn grand_boule_preview_rejects_unplaced_and_bypassed_attacks_but_keeps_an_admitted_release() {
    const ID: usize = 7;
    const RUN: usize = GRAND_BOULE_RUN_FRAMES;

    for render_before_bypass in [true, false] {
        let mut harness = Harness::new(32);
        harness.send_in_one_drain([
            GraphCommand::AddTrack(TimelineTrack::new(1)),
            register_grand_boule(ID),
            grand_boule_preview_attack(ID, 1, 77),
            insert_track_device(1, generator(ID), 0),
        ]);
        let rendered_before_bypass = usize::from(render_before_bypass);
        let (mut left, mut right) = if render_before_bypass {
            harness.send(grand_boule_preview_attack(ID, 2, 60));
            let audible = harness.render(RUN);
            assert!(audible.0.iter().any(|sample| *sample != 0.0));
            audible
        } else {
            harness.send_in_one_drain([
                grand_boule_preview_attack(ID, 2, 60),
                GraphCommand::SetBypass(ID, true),
            ]);
            (Vec::new(), Vec::new())
        };
        harness.send_in_one_drain([
            GraphCommand::SetBypass(ID, true),
            grand_boule_preview_attack(ID, 3, 77),
            grand_boule_preview_release(ID, 2),
        ]);
        let muted = harness.render(RUN);
        assert!(muted.0.iter().chain(&muted.1).all(|sample| *sample == 0.0));
        harness.send(GraphCommand::SetBypass(ID, false));

        let resumed = render_master(&mut harness, RUN, 8);
        left.extend(resumed.0);
        right.extend(resumed.1);
        let expected =
            render_grand_boule_reference(8 + rendered_before_bypass, |block, piano| {
                if block == 0 {
                    assert!(piano.push_preview_note_on(2, 60, 0.6, 0));
                }
                if block == rendered_before_bypass {
                    assert!(piano.push_preview_note_off(2, 0));
                }
            });

        assert_eq!(
            (left, right),
            expected,
            "render before bypass: {render_before_bypass}"
        );
    }
}

#[test]
fn grand_boule_preview_park_releases_prior_strikes_and_preserves_midi_stop_law() {
    const ID: usize = 7;
    const RUN: usize = GRAND_BOULE_RUN_FRAMES;
    const F5: u8 = 77;

    for rolling in [true, false] {
        let mut harness = Harness::new(32);
        track_with_grand_boule(&mut harness, 1, ID);
        if rolling {
            harness.playing();
        }
        let actual =
            render_master_at_callback_heads(
                &mut harness,
                RUN,
                12,
                |block, graph| match block {
                    0 => {
                        graph.send_in_one_drain([
                            GraphCommand::SendMidiNote(ID, note_on(F5)),
                            grand_boule_preview_attack(ID, 1, 60),
                        ]);
                    }
                    2 => {
                        graph.send_in_one_drain([
                            GraphCommand::SetTransportPlayback {
                                is_playing: false,
                                song_pos_seconds: 0.0,
                            },
                            grand_boule_preview_attack(ID, 2, 64),
                        ]);
                    }
                    4 => {
                        graph.send(grand_boule_preview_release(ID, 1));
                    }
                    6 => {
                        graph.send(grand_boule_preview_release(ID, 2));
                    }
                    _ => {}
                },
            );
        let expected = render_grand_boule_reference(12, |block, piano| match block {
            0 => {
                assert!(piano.push_preview_note_on(1, 60, 0.6, 0));
                assert!(piano.push_note_on(F5, grand_boule_velocity(), 0, 0));
            }
            2 => {
                assert!(piano.push_preview_note_off(1, 0));
                assert!(piano.push_preview_note_on(2, 64, 0.6, 0));
                if rolling {
                    assert!(piano.push_note_off_on_channel(F5, 0, 0));
                }
            }
            6 => assert!(piano.push_preview_note_off(2, 0)),
            _ => {}
        });

        assert_eq!(actual, expected, "rolling before park: {rolling}");
    }
}

#[test]
fn grand_boule_preview_reserves_admitted_releases_and_keeps_all_128_midi_slots() {
    const ID: usize = 7;
    const RUN: usize = GRAND_BOULE_RUN_FRAMES;
    const PRESSURE_STRIKES: std::ops::Range<u32> = 10..73;
    const A0: u8 = 21;
    const F5: u8 = 77;
    // Outside the piano's pitches, so only the final MIDI event makes sound.
    const EMPTY_NOTE: u8 = 0;

    let mut harness = Harness::new(512);
    track_with_grand_boule(&mut harness, 1, ID);
    let actual = render_master_at_callback_heads(&mut harness, RUN, 12, |block, graph| {
        match block {
            0 => {
                graph.send_in_one_drain([
                    grand_boule_preview_attack(ID, 1, 60),
                    grand_boule_preview_attack(ID, 2, 64),
                ]);
            }
            1 => {
                // 126 queued events and two held strikes exhaust the preview
                // budget. The refused attack cannot spend either release's slot.
                let preview_burst = PRESSURE_STRIKES.flat_map(|strike| {
                    [
                        grand_boule_preview_attack(ID, strike, A0),
                        grand_boule_preview_release(ID, strike),
                    ]
                });
                graph.send_in_one_drain(
                    preview_burst
                        .chain([
                            grand_boule_preview_attack(ID, 100, 84),
                            grand_boule_preview_release(ID, 1),
                            grand_boule_preview_release(ID, 2),
                        ])
                        .chain(
                            (0..127)
                                .map(|_| GraphCommand::SendMidiNote(ID, note_on(EMPTY_NOTE))),
                        )
                        .chain([GraphCommand::SendMidiNote(ID, note_on(F5))]),
                );
            }
            _ => {}
        }
    });
    let expected = render_grand_boule_reference(12, |block, piano| match block {
        0 => {
            assert!(piano.push_preview_note_on(1, 60, 0.6, 0));
            assert!(piano.push_preview_note_on(2, 64, 0.6, 0));
        }
        1 => {
            for strike in PRESSURE_STRIKES {
                assert!(piano.push_preview_note_on(strike, A0, 0.6, 0));
                assert!(piano.push_preview_note_off(strike, 0));
            }
            assert!(piano.push_preview_note_off(1, 0));
            assert!(piano.push_preview_note_off(2, 0));
            assert!(piano.push_note_on(F5, grand_boule_velocity(), 0, 0));
        }
        _ => {}
    });

    assert_eq!(
        midi_diagnostics(&harness).scheduler_event_buffer_overflows,
        1
    );
    assert_eq!(actual, expected);
}

#[test]
fn grand_boule_preview_panic_clears_queued_attacks_and_release_reservations() {
    const ID: usize = 7;
    const RUN: usize = GRAND_BOULE_RUN_FRAMES;
    let mut harness = Harness::new(256);
    track_with_grand_boule(&mut harness, 1, ID);

    harness.send_in_one_drain(
        (1..=64)
            .map(|strike| grand_boule_preview_attack(ID, strike, 60))
            .chain([GraphCommand::SendMidiControl(
                ID,
                MidiControlEvent {
                    controller: 120, // All Sound Off
                    value: 0,
                    channel: 0,
                },
            )])
            // Spend the full budget again. The last pair must sound
            // even though no block rendered between the bursts.
            .chain((65..128).flat_map(|strike| {
                [
                    grand_boule_preview_attack(ID, strike, 0),
                    grand_boule_preview_release(ID, strike),
                ]
            }))
            .chain([grand_boule_preview_attack(ID, 128, 77)]),
    );
    let actual = render_master(&mut harness, RUN, 4);
    let expected = render_grand_boule_reference(4, |block, piano| {
        if block == 0 {
            piano.all_notes_off();
            assert!(piano.push_preview_note_on(128, 77, 0.6, 0));
        }
    });

    assert_eq!(
        midi_diagnostics(&harness).scheduler_event_buffer_overflows,
        0
    );
    assert_eq!(actual, expected);
}

#[cfg(debug_assertions)]
#[test]
fn grand_boule_preview_callback_drains_and_renders_without_allocating() {
    const ID: usize = 7;
    const RUN: usize = GRAND_BOULE_RUN_FRAMES;
    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, 1, ID);
    let (mut left, mut right) = ([0.0; RUN], [0.0; RUN]);

    for command in [
        grand_boule_preview_attack(ID, 1, 60),
        grand_boule_preview_release(ID, 1),
    ] {
        harness.command_tx.push(command).unwrap();
        left.fill(0.0);
        right.fill(0.0);
        assert_no_alloc::assert_no_alloc(|| {
            harness.scheduler.update_graph();
            harness.scheduler.process_block(&mut left, &mut right, RUN);
        });
        assert!(left.iter().any(|sample| *sample != 0.0));
    }
}
