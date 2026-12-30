use super::*;

use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::PluginEditorWindow;
use crate::host::ui_thread::{PostedUiThread, UiThread};
use crate::state::EnginePluginInstanceData;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::ProcessingGate;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Instant;

mod offline;
mod ordering;
mod posted;
mod reclamation;
mod support;
mod teardown;

/// The name an input enumeration lists for the virtual source the cascade test opens: ALSA
/// prefixes the owning client's name, CoreMIDI lists the endpoint's own.
#[cfg(target_os = "linux")]
const CASCADE_SOURCE_LISTED_NAME: &str = "sourdaw-shutdown-fixture:sourdaw-cascade-open-input";
#[cfg(all(unix, not(target_os = "linux")))]
const CASCADE_SOURCE_LISTED_NAME: &str = "sourdaw-cascade-open-input";

/// The MIDI step is the one place the open input device is ever released
/// on the quit path, so removing it must be observable: with a connection
/// held, the report has to say the step ran and the slot has to come out
/// empty. The connection is opened against a virtual port, so no physical
/// device is needed — the stand-in for a hardware source is a virtual
/// output port, the only kind an input enumeration ever lists. Unix-only:
/// creating one requires `create_virtual`.
#[cfg(unix)]
#[test]
fn the_cascade_releases_the_open_midi_input() {
    use midir::os::unix::VirtualOutput;

    let midi_out = midir::MidiOutput::new("sourdaw-shutdown-fixture").expect("test MidiOutput");
    let _virtual_source = midi_out
        .create_virtual("sourdaw-cascade-open-input")
        .expect("virtual source port");

    let midi_in =
        midir::MidiInput::new("sourdaw-shutdown-fixture-input").expect("test MidiInput");
    let port = midi_in
        .ports()
        .into_iter()
        .find(|port| {
            midi_in.port_name(port).is_ok_and(|name| {
                crate::commands::midi::stable_port_name(&port.id(), &name)
                    == CASCADE_SOURCE_LISTED_NAME
            })
        })
        .expect("the virtual source port must be visible to an input enumeration");
    let connection = midi_in
        .connect(&port, "sourdaw-shutdown-fixture", |_, _, _| {}, ())
        .expect("opening the virtual source must succeed");
    let midi = crate::commands::midi::MidiState::with_connection_for_test(connection);

    let report = shutdown(
        &CollabState::default(),
        &midi,
        &AppState::default(),
        Some(&NoWindowHost),
    );

    assert!(
        report.closed_midi_input,
        "the cascade must report releasing the open device"
    );
    assert!(
        !midi.close_open_input(),
        "nothing may be left open for a second pass to find"
    );
}

/// The complement, runnable everywhere: a session that never opened an
/// input reports no MIDI step, rather than a fabricated close.
#[test]
fn the_cascade_reports_no_midi_step_when_no_input_was_open() {
    let report = shutdown(
        &CollabState::default(),
        &MidiState::default(),
        &AppState::default(),
        Some(&NoWindowHost),
    );

    assert!(!report.closed_midi_input);
}
