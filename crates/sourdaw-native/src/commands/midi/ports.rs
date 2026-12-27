use super::messages::build_midi_message_payload;
use super::state::{MidiConnectionSlot, MidiState};
use crate::events::{EventSink, EventSinkExt};
use midir::MidiInput;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;

/// Info about a MIDI input port, sent to the frontend.
#[derive(Debug, Clone, Serialize)]
pub struct MidiDeviceInfo {
    pub index: usize,
    /// The identity a saved selection is keyed on. midir's own port id where
    /// the backend supplies a replug-stable one — the CoreMIDI unique id on
    /// macOS, the device-interface path on Windows — and the name/ordinal
    /// fallback of [`assign_port_ids`] where it does not (no id at all, the
    /// CoreMIDI degenerate "0", or ALSA's session-scoped `client:port`).
    /// `index` is the handle `open_midi_input` takes and is only valid for
    /// this enumeration.
    pub id: String,
    pub name: String,
}

/// The id midir reports for a port that carries no identity. CoreMIDI maps an
/// endpoint without a system-assigned unique id to `unwrap_or(0)`, so several
/// such endpoints all read "0"; an empty string means the backend had nothing
/// at all. Neither distinguishes ports, so both fall back to names.
pub(crate) const DEGENERATE_PORT_ID: &str = "0";

/// Whether a backend id names only this session's connection, not the device.
///
/// midir's ALSA backend formats a port id as `{client}:{port}`, and ALSA
/// client numbers are handed out as clients connect: the same physical device
/// reads differently after every replug or reboot, so such an id is exactly as
/// unstable as the enumeration index this identity replaced. Persisting one
/// would leave the saved selection dead on every session after the first —
/// the never-settles behavior this surface exists to fix (#2016). CoreMIDI ids
/// are pure digits and WinMM ids are device-interface paths, so neither can
/// collide with the digits-colon-digits shape and the rule cannot demote a
/// stable id.
fn is_session_scoped_backend_id(raw_id: &str) -> bool {
    let Some((client, port)) = raw_id.split_once(':') else {
        return false;
    };
    let is_all_digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    is_all_digits(client) && is_all_digits(port)
}

/// Whether midir's own port id can serve as the persisted-selection identity.
fn is_usable_port_id(raw_id: &str) -> bool {
    !raw_id.is_empty() && raw_id != DEGENERATE_PORT_ID && !is_session_scoped_backend_id(raw_id)
}

/// A port's name without the session-scoped address midir's ALSA backend
/// appends to it.
///
/// midir names an ALSA port `"{client name}:{port name} {client}:{port}"`, so
/// the name carries the same replug-scoped `client:port` its id does. Left in,
/// the name-scheme fallback would persist that address after all, and the
/// saved selection would die on every replug. Names from other backends, and
/// any name that does not end with its own session-scoped id, are kept whole.
pub(crate) fn stable_port_name(raw_id: &str, name: &str) -> String {
    if !is_session_scoped_backend_id(raw_id) {
        return name.to_owned();
    }
    name.strip_suffix(raw_id)
        .and_then(|rest| rest.strip_suffix(' '))
        .filter(|rest| !rest.is_empty())
        .unwrap_or(name)
        .to_owned()
}

/// The persisted-selection id for every port of one enumeration, in order.
///
/// A port whose midir id is usable keeps it. Per backend: macOS CoreMIDI
/// assigns endpoints system-unique ids that survive replugs, and Windows WinMM
/// ids are the device-interface path, equally stable — so the user's saved
/// selection follows the device. A port without a usable id falls back to the
/// name scheme this identity used before ids crossed the wire (#2016): no id
/// at all, CoreMIDI's degenerate "0", or an ALSA `client:port`, whose client
/// number is reassigned on every replug. The fallback keeps a unique name as
/// the id, and qualifies only ports that share a name — `name #ordinal`, by
/// their ordinal among the same-named fallback ports so an unrelated device
/// joining or leaving cannot renumber them.
///
/// Pure so the fallback rule is testable without any device attached.
pub(crate) fn assign_port_ids(ports: &[(String, String)]) -> Vec<String> {
    let mut fallback_totals: HashMap<&str, usize> = HashMap::new();
    for (raw_id, name) in ports {
        if !is_usable_port_id(raw_id) {
            *fallback_totals.entry(name.as_str()).or_default() += 1;
        }
    }

    let mut fallback_ordinals: HashMap<&str, usize> = HashMap::new();
    ports
        .iter()
        .map(|(raw_id, name)| {
            if is_usable_port_id(raw_id) {
                return raw_id.clone();
            }
            let name = name.as_str();
            let ordinal = fallback_ordinals.entry(name).or_default();
            let this = *ordinal;
            *ordinal += 1;
            match fallback_totals.get(name) {
                Some(1) | None => name.to_owned(),
                Some(_) => format!("{name} #{this}"),
            }
        })
        .collect()
}

/// List all available MIDI input ports.
///
/// Enumeration never opens a device: `MidiInput::new` plus `ports()` reads the
/// system's port table only.
pub fn list_midi_inputs() -> Result<Vec<MidiDeviceInfo>, String> {
    let midi_in = MidiInput::new("sourdaw-enumerate")
        .map_err(|e| format!("Failed to create MIDI input: {e}"))?;

    let ports = midi_in.ports();
    let named: Vec<(String, String)> = ports
        .iter()
        .enumerate()
        .map(|(i, port)| {
            let raw_id = port.id();
            let name = midi_in
                .port_name(port)
                .map(|name| stable_port_name(&raw_id, &name))
                .unwrap_or_else(|_| format!("Port {i}"));
            (raw_id, name)
        })
        .collect();
    let ids = assign_port_ids(&named);

    Ok(named
        .into_iter()
        .zip(ids)
        .enumerate()
        .map(|(index, ((_, name), id))| MidiDeviceInfo { index, id, name })
        .collect())
}

/// Open a MIDI input port by index. Incoming MIDI messages are forwarded
/// to the frontend as `midi-message` events.
pub fn open_midi_input(
    port_index: usize,
    events: Arc<dyn EventSink>,
    midi_state: &MidiState,
) -> Result<String, String> {
    let open_generation = MidiConnectionSlot::begin_open(&midi_state.slot)?;

    let midi_in =
        MidiInput::new("sourdaw-input").map_err(|e| format!("Failed to create MIDI input: {e}"))?;

    let ports = midi_in.ports();
    let port = ports.get(port_index).ok_or_else(|| {
        format!(
            "Port index {port_index} out of range (found {} ports)",
            ports.len()
        )
    })?;

    let port_name = midi_in
        .port_name(port)
        .unwrap_or_else(|_| format!("Port {port_index}"));

    let name_for_callback = port_name.clone();
    let connection = midi_in
        .connect(
            port,
            "sourdaw-midi-listener",
            move |timestamp, message, _| {
                let Some(payload) =
                    build_midi_message_payload(&name_for_callback, timestamp, message)
                else {
                    return;
                };
                events.emit("midi-message", payload);
            },
            (),
        )
        .map_err(|e| format!("Failed to open MIDI port: {e}"))?;

    MidiConnectionSlot::finish_open(&midi_state.slot, open_generation, connection)?;

    Ok(port_name)
}

/// Close the currently open MIDI input port.
pub fn close_midi_input(midi_state: &MidiState) -> Result<(), String> {
    MidiConnectionSlot::close_slot(&midi_state.slot)?;
    Ok(())
}
