use super::super::ports::{assign_port_ids, stable_port_name, DEGENERATE_PORT_ID};

fn port(raw_id: &str, name: &str) -> (String, String) {
    (raw_id.to_owned(), name.to_owned())
}

#[test]
fn a_usable_backend_id_is_the_identity_even_when_names_collide() {
    // Two units of one controller are distinct device instances on Windows
    // and macOS: their midir ids differ, so nothing may qualify them.
    let ports = vec![port("254", "MPK Mini"), port("817", "MPK Mini")];

    assert_eq!(assign_port_ids(&ports), vec!["254", "817"]);
}

#[test]
fn a_lone_nameless_backend_id_falls_back_to_the_bare_name() {
    let ports = vec![
        port("254", "Launchkey"),
        port(DEGENERATE_PORT_ID, "MPK Mini"),
    ];

    assert_eq!(assign_port_ids(&ports), vec!["254", "MPK Mini"]);
}

#[test]
fn degenerate_ids_on_same_named_ports_are_qualified_by_ordinal() {
    // CoreMIDI's unwrap_or(0) collapses every endpoint without a unique id
    // to the same "0", so two such units differ by nothing but their name
    // — and only those are qualified, by ordinal among themselves.
    let ports = vec![
        port(DEGENERATE_PORT_ID, "MPK Mini"),
        port(DEGENERATE_PORT_ID, "Built-in"),
        port(DEGENERATE_PORT_ID, "MPK Mini"),
    ];

    assert_eq!(
        assign_port_ids(&ports),
        vec!["MPK Mini #0", "Built-in", "MPK Mini #1"]
    );
}

#[test]
fn fallback_ordinals_do_not_renumber_when_an_unrelated_port_leaves() {
    let before = vec![
        port(DEGENERATE_PORT_ID, "MPK Mini"),
        port(DEGENERATE_PORT_ID, "Built-in"),
        port(DEGENERATE_PORT_ID, "MPK Mini"),
    ];
    let after = vec![
        port(DEGENERATE_PORT_ID, "MPK Mini"),
        port(DEGENERATE_PORT_ID, "MPK Mini"),
    ];

    assert_eq!(
        assign_port_ids(&after),
        assign_port_ids(&before)
            .into_iter()
            .filter(|id| id != "Built-in")
            .collect::<Vec<_>>(),
        "an unrelated port leaving must not shift the survivors' ordinals"
    );
}

#[test]
fn an_empty_backend_id_is_as_unusable_as_the_degenerate_one() {
    let ports = vec![port("", "Solo Controller")];

    assert_eq!(assign_port_ids(&ports), vec!["Solo Controller"]);
}

#[test]
fn an_alsa_session_id_falls_back_to_the_name_scheme() {
    // ALSA's `client:port` is reassigned on every replug, so persisting it
    // would leave the saved selection dead on the next session.
    let ports = vec![port("128:0", "MPK Mini"), port("254", "Launchkey")];

    assert_eq!(assign_port_ids(&ports), vec!["MPK Mini", "254"]);
}

#[test]
fn an_alsa_port_name_drops_its_session_scoped_address() {
    // midir's ALSA backend names a port "{client}:{port} {client id}:{port id}".
    assert_eq!(
        stable_port_name("24:0", "MPK Mini:MPK Mini MIDI 1 24:0"),
        "MPK Mini:MPK Mini MIDI 1"
    );
    assert_eq!(
        stable_port_name("128:0", "sourdaw-out:virtual 128:0"),
        "sourdaw-out:virtual"
    );
}

#[test]
fn a_port_name_is_kept_whole_unless_it_ends_with_its_own_session_address() {
    let rows = [
        (
            "24:0",
            "MPK Mini:MPK Mini MIDI 1 24:1",
            "MPK Mini:MPK Mini MIDI 1 24:1",
        ),
        (
            "24:0",
            "MPK Mini:MPK Mini MIDI 124:0",
            "MPK Mini:MPK Mini MIDI 124:0",
        ),
        ("24:0", "24:0", "24:0"),
        ("24:0", " 24:0", " 24:0"),
        ("254", "Launchkey 254", "Launchkey 254"),
        ("", "Solo Controller", "Solo Controller"),
    ];
    for (raw_id, name, expected) in rows {
        assert_eq!(stable_port_name(raw_id, name), expected, "{raw_id} {name}");
    }
}

#[test]
fn an_alsa_device_keeps_its_fallback_id_across_a_replug() {
    let name_before = stable_port_name("24:0", "MPK Mini:MPK Mini MIDI 1 24:0");
    let name_after = stable_port_name("28:0", "MPK Mini:MPK Mini MIDI 1 28:0");
    let before = assign_port_ids(&[port("24:0", &name_before)]);
    let after = assign_port_ids(&[port("28:0", &name_after)]);

    assert_eq!(before, after);
    assert_eq!(before, vec!["MPK Mini:MPK Mini MIDI 1"]);
}

#[test]
fn same_named_alsa_ports_stay_distinct_after_their_addresses_are_dropped() {
    let listed = [
        ("24:0", "MPK Mini:MPK Mini MIDI 1 24:0"),
        ("28:0", "MPK Mini:MPK Mini MIDI 1 28:0"),
    ];
    let ports: Vec<_> = listed
        .iter()
        .map(|(raw_id, name)| port(raw_id, &stable_port_name(raw_id, name)))
        .collect();

    assert_eq!(
        assign_port_ids(&ports),
        vec!["MPK Mini:MPK Mini MIDI 1 #0", "MPK Mini:MPK Mini MIDI 1 #1"]
    );
}

#[test]
fn an_id_saved_with_the_alsa_address_matches_no_listed_port() {
    // A build that kept the address saved "client:port N:M" as the id. That
    // id already died on every replug, so it is not migrated: the next
    // enumeration lists only the address-free id and the user selects once.
    let saved_by_previous_build = "MPK Mini:MPK Mini MIDI 1 24:0";
    let name = stable_port_name("24:0", "MPK Mini:MPK Mini MIDI 1 24:0");
    let ids = assign_port_ids(&[port("24:0", &name)]);

    assert_eq!(ids, vec!["MPK Mini:MPK Mini MIDI 1"]);
    assert!(!ids.iter().any(|id| id == saved_by_previous_build));
}

#[test]
fn core_midi_and_winmm_names_and_ids_are_untouched() {
    // CoreMIDI: a system-unique numeric id, the endpoint's own name — here
    // one that happens to end with the same digits, which must stay.
    let core_midi = ("7", "IAC Driver Bus 7");
    // WinMM: the device-interface path as id, the product name.
    let winmm = (r"\\?\USB#VID_0763&PID_0159#MIDI", "Launchkey MK3 0:1");
    for (raw_id, name) in [core_midi, winmm] {
        assert_eq!(stable_port_name(raw_id, name), name, "{raw_id}");
    }
    let ports = [port(core_midi.0, core_midi.1), port(winmm.0, winmm.1)];

    assert_eq!(assign_port_ids(&ports), vec![core_midi.0, winmm.0]);
}

#[test]
fn same_named_alsa_ports_are_qualified_by_ordinal() {
    let ports = vec![port("128:0", "MPK Mini"), port("130:0", "MPK Mini")];

    assert_eq!(assign_port_ids(&ports), vec!["MPK Mini #0", "MPK Mini #1"]);
}

#[test]
fn the_session_scoped_rule_cannot_demote_a_stable_backend_id() {
    // CoreMIDI ids are pure digits and WinMM ids are device-interface
    // paths; neither can match the digits-colon-digits ALSA shape, so a
    // stable id always survives the usability gate.
    let winmm_path = r"\\?\USB#VID_0763&PID_0159#MIDI";
    let ports = vec![port("128:0", "MPK Mini"), port(winmm_path, "Launchkey")];

    assert_eq!(assign_port_ids(&ports), vec!["MPK Mini", winmm_path]);
}

/// A virtual port is the only device-free way to prove end-to-end that one
/// port's id survives a second enumeration through a second `MidiInput`
/// instance — the exact question a saved selection asks on the next
/// launch. The stand-in for a hardware *source* is a virtual *output*
/// port: an input's own virtual port is a destination endpoint and never
/// lists in an input enumeration. Unix-only: `create_virtual` has no
/// Windows implementation.
#[cfg(unix)]
#[test]
fn a_virtual_port_keeps_its_id_across_enumerations_and_instances() {
    use super::super::ports::{list_midi_inputs, MidiDeviceInfo};
    use midir::os::unix::VirtualOutput;
    use midir::MidiOutput;

    let midi_out = MidiOutput::new("sourdaw-id-stability-server").expect("test MidiOutput");
    let _virtual_source = midi_out
        .create_virtual("sourdaw-virtual-id-test")
        .expect("virtual source port");

    let enumerate = || list_midi_inputs().expect("enumeration must succeed");
    let find = |devices: &[MidiDeviceInfo]| {
        devices
            .iter()
            .find(|device| device.name == VIRTUAL_PORT_LISTED_NAME)
            .expect("the virtual port must be visible to a fresh enumeration")
            .id
            .clone()
    };

    let first = find(&enumerate());
    let second = find(&enumerate());

    assert_eq!(
        first, second,
        "the same physical port must not change identity between enumerations"
    );
    #[cfg(target_os = "linux")]
    assert_eq!(
        first, VIRTUAL_PORT_LISTED_NAME,
        "an ALSA port's id must not carry its session-scoped client:port"
    );
}

/// The name an enumeration lists for the virtual port above: ALSA prefixes
/// the owning client's name, CoreMIDI lists the endpoint's own.
#[cfg(target_os = "linux")]
const VIRTUAL_PORT_LISTED_NAME: &str = "sourdaw-id-stability-server:sourdaw-virtual-id-test";
#[cfg(all(unix, not(target_os = "linux")))]
const VIRTUAL_PORT_LISTED_NAME: &str = "sourdaw-virtual-id-test";
