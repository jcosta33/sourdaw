//! Host and plugin note, parameter and MIDI event delivery.

use super::support::*;
use super::*;

// ── Note events ─────────────────────────────────────────────────────

/// CLAP addresses an event by the sample it lands on, in the event header's
/// `time`. Stamping every note at zero would collapse a block's worth of
/// timing onto its first frame, so a phrase written across a block would
/// sound as a chord at its head.
#[test]
fn a_notes_frame_offset_becomes_the_event_headers_time() {
    let mut scratch = Vec::with_capacity(MAX_MIDI_EVENTS_PER_BLOCK);

    fill_midi_scratch(
        &mut scratch,
        &[
            host_note(60, 100, 1, true, 0),
            host_note(64, 100, 1, true, 37),
            host_note(64, 0, 1, false, 511),
        ],
        ClapNotePort::default(),
    );

    let stamps: Vec<(u32, u16, i16)> = scratch
        .iter()
        .map(|event| {
            // SAFETY: every slot here was written as a key, headed by
            // the header `header` points at.
            let note = unsafe { *event.header().cast::<clap_event_note>() };
            (note.header.time, note.header.type_, note.key)
        })
        .collect();
    assert_eq!(
        stamps,
        vec![
            (0, CLAP_EVENT_NOTE_ON, 60),
            (37, CLAP_EVENT_NOTE_ON, 64),
            (511, CLAP_EVENT_NOTE_OFF, 64),
        ]
    );
}

/// The scratch is reserved once and refilled in place. A caller breaking
/// the seam's per-call bound cannot make it grow on the audio thread.
#[test]
fn a_caller_past_the_seams_bound_cannot_grow_the_scratch() {
    let mut scratch = Vec::with_capacity(MAX_MIDI_EVENTS_PER_BLOCK);
    let notes: Vec<HostMidiEvent> = (0..MAX_MIDI_EVENTS_PER_BLOCK + 4)
        .map(|index| host_note(60, 100, 0, true, index as u32))
        .collect();

    fill_midi_scratch(&mut scratch, &notes, ClapNotePort::default());

    assert_eq!(scratch.len(), MAX_MIDI_EVENTS_PER_BLOCK);
    assert_eq!(scratch.capacity(), MAX_MIDI_EVENTS_PER_BLOCK);
}

// ── Event delivery at the engine's per-block capacity ───────────────

/// The slot hands a wrapper up to one engine block of events per call and
/// then counts them delivered. Every one of them — the note-offs past the
/// old 64-event cut included — must be in the list the plugin reads, in
/// order, with its frame offset.
#[test]
fn every_event_of_a_full_engine_block_reaches_the_plugins_event_list() {
    let _guard = event_read_test_guard();
    let mut wrapper = event_reading_wrapper();
    let notes = full_block_of_notes();
    assert!(
        !notes[65].is_note_on,
        "the block carries a note-off past index 64"
    );

    process_events(&mut wrapper, &notes, &[]);

    assert_eq!(*read_events(), expected_notes(&notes));
}

/// Parameter values and notes share one list. A block full of both must
/// hand the plugin all of each — parameters first, at the block's head,
/// then every note — with neither crowding the other out.
#[test]
fn a_full_block_of_parameters_and_notes_reaches_the_plugin_whole() {
    let _guard = event_read_test_guard();
    let mut wrapper = event_reading_wrapper();
    let notes = full_block_of_notes();
    let updates: Vec<HostParameterUpdate> = (0..MAX_PARAMETER_EVENTS as u32)
        .map(|param_id| HostParameterUpdate {
            param_id: 1_000 + param_id,
            value: 0.5,
            sample_offset: 0,
        })
        .collect();

    process_events(&mut wrapper, &notes, &updates);

    let mut expected: Vec<ReadEvent> = updates
        .iter()
        .map(|update| (CLAP_EVENT_PARAM_VALUE, 0, update.param_id))
        .collect();
    expected.extend(expected_notes(&notes));
    assert_eq!(*read_events(), expected);
}

/// A parameter update's sample offset becomes its header's `time`, and
/// parameter values and notes are merged into one list in non-decreasing
/// time, as CLAP requires of `in_events`. At one time a parameter value is
/// read ahead of a note, so a note sounds with the value written for its
/// own sample. Two points for one parameter both reach the plugin, in order.
#[test]
fn parameter_values_and_notes_reach_the_plugin_merged_in_time_order() {
    let _guard = event_read_test_guard();
    let mut wrapper = event_reading_wrapper();
    let notes = [
        host_note(60, 100, 0, true, 10),
        host_note(60, 0, 0, false, 100),
    ];
    let updates = [
        HostParameterUpdate {
            param_id: 4,
            value: 0.2,
            sample_offset: 10,
        },
        HostParameterUpdate {
            param_id: 4,
            value: 0.8,
            sample_offset: 200,
        },
    ];

    process_events(&mut wrapper, &notes, &updates);

    assert_eq!(
        *read_events(),
        vec![
            (CLAP_EVENT_PARAM_VALUE, 10, 4),
            (CLAP_EVENT_NOTE_ON, 10, 60),
            (CLAP_EVENT_NOTE_OFF, 100, 60),
            (CLAP_EVENT_PARAM_VALUE, 200, 4),
        ]
    );
}

/// A channel message joins the same time-ordered merge as a key: it lands
/// between parameter values by its own sample, and at one time it is read
/// after the parameter value written there.
#[test]
fn channel_messages_reach_the_plugin_merged_in_time_order_with_parameters() {
    let _guard = event_read_test_guard();
    let mut wrapper = event_reading_wrapper();
    let messages = [
        HostMidiEvent {
            message: HostMidiMessage::ControlChange {
                controller: 64,
                value: 127,
            },
            ..host_note(0, 0, 0, false, 10)
        },
        HostMidiEvent {
            message: HostMidiMessage::PitchBend { value: 12_000 },
            ..host_note(0, 0, 0, false, 120)
        },
    ];
    let updates = [
        HostParameterUpdate {
            param_id: 4,
            value: 0.2,
            sample_offset: 10,
        },
        HostParameterUpdate {
            param_id: 4,
            value: 0.8,
            sample_offset: 200,
        },
    ];

    process_events(&mut wrapper, &messages, &updates);

    assert_eq!(
        *read_events(),
        vec![
            (CLAP_EVENT_PARAM_VALUE, 10, 4),
            (CLAP_EVENT_MIDI, 10, u32::MAX),
            (CLAP_EVENT_MIDI, 120, u32::MAX),
            (CLAP_EVENT_PARAM_VALUE, 200, 4),
        ]
    );
}

/// Merging a full block of parameter values and notes into one time-ordered
/// list fills the order scratch to its bound, and it was reserved when the
/// wrapper was built: the block allocates nothing. Measured with the
/// crate's per-thread counting allocator over the first `process` call.
/// Mutation: build the wrapper with a zero-capacity `event_order_scratch`
/// — the merge allocates on the audio thread.
#[test]
fn a_full_merged_block_performs_no_heap_allocation() {
    let _guard = event_read_test_guard();
    let mut wrapper = event_reading_wrapper();
    let notes = full_block_of_notes();
    let updates: Vec<HostParameterUpdate> = (0..MAX_PARAMETER_EVENTS as u32)
        .map(|param_id| HostParameterUpdate {
            param_id: 1_000 + param_id,
            value: 0.5,
            sample_offset: (param_id * 3) % 256,
        })
        .collect();
    // The stub's own log grows with the events it reads; reserving it here
    // keeps that growth out of the count without a warm-up block, which
    // would also grow the order scratch and hide an unreserved one.
    read_events().reserve(MAX_PARAMETER_EVENTS + MAX_MIDI_EVENTS_PER_BLOCK);

    let before = crate::allocation_counter::allocation_count();
    process_events(&mut wrapper, &notes, &updates);
    let after = crate::allocation_counter::allocation_count();

    assert_eq!(
        read_events().len(),
        MAX_PARAMETER_EVENTS + MAX_MIDI_EVENTS_PER_BLOCK,
        "the measured block was not the full one"
    );
    assert_eq!(
        after - before,
        0,
        "the merged block allocated {} times",
        after - before
    );
}

// ── Note ports decide whether events are routed ───────────────────────

#[test]
fn a_plugin_declaring_a_clap_dialect_note_input_accepts_midi() {
    let _guard = NOTE_PORTS_TEST_LOCK.lock().unwrap();
    NOTE_PORT_DIALECTS.store(CLAP_NOTE_DIALECT_CLAP, Ordering::Relaxed);
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(note_ports_get_extension);

    assert!(
        // SAFETY: a stack stub whose only callback is the sound `get_extension`.
        unsafe { ClapWrapper::read_note_input_port(&plugin) }.is_some(),
        "an input port speaking the dialect this host's events are in takes those events"
    );
}

#[test]
fn a_plugin_with_no_note_ports_extension_refuses_midi() {
    let _guard = NOTE_PORTS_TEST_LOCK.lock().unwrap();
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension); // answers everything but note ports

    assert!(
        // SAFETY: a stack stub whose only callback is the sound `get_extension`.
        unsafe { ClapWrapper::read_note_input_port(&plugin) }.is_none(),
        "no clap.note-ports means no note input, per the spec's own rule"
    );
}

#[test]
fn a_plugin_whose_ports_speak_only_midi_family_dialects_refuses_midi() {
    let _guard = NOTE_PORTS_TEST_LOCK.lock().unwrap();
    use clap_sys::ext::note_ports::CLAP_NOTE_DIALECT_MIDI;
    NOTE_PORT_DIALECTS.store(CLAP_NOTE_DIALECT_MIDI, Ordering::Relaxed);
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(note_ports_get_extension);

    assert!(
            // SAFETY: a stack stub whose only callback is the sound `get_extension`.
            unsafe { ClapWrapper::read_note_input_port(&plugin) }.is_none(),
            "this host sends clap_event_note; a port that does not list the CLAP dialect cannot read them"
        );
}

/// The wrapper must forward its own answer, not the seam's default `true`
/// — that default routed notes at every effect in the rack.
#[test]
fn the_wrapper_answers_accepts_midi_from_its_own_note_port_query() {
    let mut wrapper = stub_wrapper(stub_plugin_ptr());
    assert!(AudioPlugin::accepts_midi(&wrapper));

    wrapper.accepts_note_events = false;

    assert!(!AudioPlugin::accepts_midi(&wrapper));
}

// ── Channel messages follow the note port's dialects ────────────────

#[test]
fn a_port_speaking_only_the_clap_dialect_receives_notes_and_no_midi_events() {
    use clap_sys::ext::note_ports::CLAP_NOTE_DIALECT_CLAP as CLAP;
    assert_eq!(events_received_with_note_ports(&[CLAP]), keys_only_on(0));
}

#[test]
fn a_port_speaking_clap_and_midi_dialects_receives_both() {
    use clap_sys::ext::note_ports::{
        CLAP_NOTE_DIALECT_CLAP as CLAP, CLAP_NOTE_DIALECT_MIDI as MIDI,
    };
    assert_eq!(
        events_received_with_note_ports(&[CLAP | MIDI]),
        everything_on(0)
    );
}

#[test]
fn a_port_speaking_clap_and_mpe_dialects_receives_both() {
    use clap_sys::ext::note_ports::{
        CLAP_NOTE_DIALECT_CLAP as CLAP, CLAP_NOTE_DIALECT_MIDI_MPE as MPE,
    };
    assert_eq!(
        events_received_with_note_ports(&[CLAP | MPE]),
        everything_on(0)
    );
}

#[test]
fn events_go_to_the_first_port_speaking_the_clap_dialect() {
    use clap_sys::ext::note_ports::{
        CLAP_NOTE_DIALECT_CLAP as CLAP, CLAP_NOTE_DIALECT_MIDI as MIDI,
    };
    assert_eq!(
        events_received_with_note_ports(&[MIDI, CLAP]),
        keys_only_on(1)
    );
    assert_eq!(
        events_received_with_note_ports(&[MIDI, CLAP | MIDI, CLAP]),
        everything_on(1)
    );
}

#[test]
fn selected_port_receives_note_channels_and_midi_bytes_at_their_offsets() {
    use clap_sys::ext::note_ports::{
        CLAP_NOTE_DIALECT_CLAP as CLAP, CLAP_NOTE_DIALECT_MIDI as MIDI,
    };

    let _guard = dialect_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut wrapper = load_with_note_ports(&[MIDI, CLAP | MIDI]);
    let messages = [
        host_note(67, 100, 3, true, 11),
        HostMidiEvent {
            channel: 5,
            ..channel_message(
                HostMidiMessage::ControlChange {
                    controller: 64,
                    value: 127,
                },
                23,
            )
        },
        HostMidiEvent {
            channel: 7,
            ..channel_message(HostMidiMessage::PitchBend { value: 9000 }, 37)
        },
        HostMidiEvent {
            channel: 9,
            ..channel_message(HostMidiMessage::ChannelPressure { value: 90 }, 51)
        },
        host_note(67, 0, 3, false, 65),
    ];

    process_events(&mut wrapper, &messages, &[]);

    assert_eq!(
        *PORT_EVENTS.lock().unwrap(),
        vec![
            PortEvent::Note {
                type_: CLAP_EVENT_NOTE_ON,
                time: 11,
                port: 1,
                channel: 3,
                key: 67,
            },
            PortEvent::Midi {
                time: 23,
                port: 1,
                data: [0xB5, 64, 127],
            },
            PortEvent::Midi {
                time: 37,
                port: 1,
                data: [0xE7, 40, 70],
            },
            PortEvent::Midi {
                time: 51,
                port: 1,
                data: [0xD9, 90, 0],
            },
            PortEvent::Note {
                type_: CLAP_EVENT_NOTE_OFF,
                time: 65,
                port: 1,
                channel: 3,
                key: 67,
            },
        ]
    );
}

#[test]
fn withheld_channel_messages_are_counted_and_reported_once() {
    let _guard = dialect_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut wrapper = load_with_note_ports(&[clap_sys::ext::note_ports::CLAP_NOTE_DIALECT_CLAP]);
    take_pending_process_refusal_signal();

    process_events(&mut wrapper, &keys_around_channel_messages(), &[]);

    assert!(
        take_pending_process_refusal_signal(),
        "the loss asks the control path to report it"
    );
    process_events(&mut wrapper, &keys_around_channel_messages(), &[]);
    let reports = wrapper.take_dropped_value_reports();
    assert_eq!(reports.len(), 1, "{reports:?}");
    assert!(
        reports[0].contains("org.sourdaw.test.note-dialects")
            && reports[0].contains("6 controller, pitch-bend and pressure messages"),
        "{reports:?}"
    );
    process_events(&mut wrapper, &keys_around_channel_messages(), &[]);
    assert_eq!(wrapper.take_dropped_value_reports(), Vec::<String>::new());
}

/// An offline instance gets no reporting visit, so its drop is the only
/// place its losses can be said. Run in a child process, whose standard
/// error holds nothing but this instance's lines.
#[test]
fn a_dropped_instance_says_each_loss_it_had_not_reported_once() {
    const CHILD: &str = "SOURDAW_CLAP_DROP_REPORT_CHILD";
    let name =
        "clap_wrapper::tests::events::a_dropped_instance_says_each_loss_it_had_not_reported_once";
    if let Ok(reported) = std::env::var(CHILD) {
        let mut wrapper = stub_wrapper(stub_plugin_ptr());
        wrapper.held_host_writes.dropped = 2;
        wrapper.withheld_midi = 3;
        if reported == "live" {
            wrapper.report_plugin_observations();
        }
        drop(wrapper);
        return;
    }

    for reported in ["never", "live"] {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([name, "--exact", "--nocapture"])
            .env(CHILD, reported)
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{said}");
        assert_eq!(
            said.matches("2 parameter writes").count(),
            1,
            "{reported}: {said}"
        );
        assert_eq!(
            said.matches("3 controller").count(),
            1,
            "{reported}: {said}"
        );
    }
}
