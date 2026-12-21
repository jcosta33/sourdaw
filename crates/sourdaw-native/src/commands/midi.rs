use crate::events::{EventSink, EventSinkExt};
use midir::{MidiInput, MidiInputConnection, MidiOutput, MidiOutputConnection};
use rusb::{Context, DeviceHandle, UsbContext};
use serde::Serialize;
use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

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

/// Payload emitted for each incoming MIDI message.
#[derive(Debug, Clone, Serialize)]
pub struct MidiMessagePayload {
    pub port: String,
    pub timestamp: u64,
    pub data: Vec<u8>,
}

const MIN_MIDI_MESSAGE_BYTES: usize = 2;
const MAX_MIDI_MESSAGE_BYTES: usize = 3;
const PUSH2_VENDOR_ID: u16 = 0x2982;
const PUSH2_PRODUCT_ID: u16 = 0x1967;
const PUSH2_DISPLAY_INTERFACE: u8 = 0;
const PUSH2_DISPLAY_ENDPOINT: u8 = 0x01;
const PUSH2_DISPLAY_HEADER_BYTES: usize = 16;
const PUSH2_DISPLAY_PAYLOAD_BYTES: usize = 160 * 2_048;
const PUSH2_MAX_MIDI_BYTES: usize = 23;
const PUSH2_USB_TIMEOUT: Duration = Duration::from_secs(1);

/// Why a Push transport step failed. `Display` is the text the shell receives.
#[derive(Debug)]
enum PushTransportError {
    UnsupportedModel,
    LockPoisoned,
    ModelConflict {
        connected: String,
        requested: String,
    },
    CreateMidiOutput(midir::InitError),
    OpenMidiOutput(midir::ConnectErrorKind),
    CreateMidiInput(midir::InitError),
    OpenMidiInput(midir::ConnectErrorKind),
    PortNotFound {
        model: String,
    },
    MultiplePorts {
        model: String,
    },
    UsbInit(rusb::Error),
    UsbEnumerate(rusb::Error),
    UsbDescriptor(rusb::Error),
    MultipleDisplays,
    DisplayNotFound,
    OpenDisplay(rusb::Error),
    ClaimDisplay(rusb::Error),
    NotConnected,
    Push2NotConnected,
    NoHostWritableDisplay,
    SendMidi(midir::SendError),
    WriteDisplay(rusb::Error),
    ShortDisplayWrite {
        written: usize,
        expected: usize,
    },
    TaskFailed(tokio::task::JoinError),
}

impl<T> From<PoisonError<T>> for PushTransportError {
    fn from(_: PoisonError<T>) -> Self {
        Self::LockPoisoned
    }
}

impl fmt::Display for PushTransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedModel => f.write_str("Unsupported Ableton Push model"),
            Self::LockPoisoned => write!(f, "Push 2 lock error: {}", PoisonError::new(())),
            Self::ModelConflict {
                connected,
                requested,
            } => write!(
                f,
                "Ableton {connected} is already connected; disconnect it before opening {requested}"
            ),
            Self::CreateMidiOutput(error) => {
                write!(f, "Failed to create Push MIDI output: {error}")
            }
            Self::OpenMidiOutput(kind) => write!(f, "Failed to open Push MIDI output: {kind}"),
            Self::CreateMidiInput(error) => write!(f, "Failed to create Push MIDI input: {error}"),
            Self::OpenMidiInput(kind) => write!(f, "Failed to open Push MIDI input: {kind}"),
            Self::PortNotFound { model } => write!(f, "Ableton {model} MIDI port was not found"),
            Self::MultiplePorts { model } => write!(
                f,
                "Multiple Ableton {model} MIDI ports were found; connect one device"
            ),
            Self::UsbInit(error) => write!(f, "Failed to initialize USB: {error}"),
            Self::UsbEnumerate(error) => write!(f, "Failed to enumerate USB devices: {error}"),
            Self::UsbDescriptor(error) => write!(f, "Failed to read USB descriptor: {error}"),
            Self::MultipleDisplays => {
                f.write_str("Multiple Ableton Push 2 USB displays were found; connect one device")
            }
            Self::DisplayNotFound => f.write_str("Ableton Push 2 USB display was not found"),
            Self::OpenDisplay(error) => write!(f, "Failed to open Push 2 USB display: {error}"),
            Self::ClaimDisplay(error) => {
                write!(f, "Failed to claim Push 2 display interface: {error}")
            }
            Self::NotConnected => f.write_str("Ableton Push is not connected"),
            Self::Push2NotConnected => f.write_str("Ableton Push 2 is not connected"),
            Self::NoHostWritableDisplay => {
                f.write_str("The connected Push model has no host-writable display")
            }
            Self::SendMidi(error) => write!(f, "Failed to send Push MIDI: {error}"),
            Self::WriteDisplay(error) => write!(f, "Failed to write Push 2 display: {error}"),
            Self::ShortDisplayWrite { written, expected } => {
                write!(f, "Push 2 display wrote {written} of {expected} bytes")
            }
            Self::TaskFailed(error) => write!(f, "Push transport task failed: {error}"),
        }
    }
}

impl std::error::Error for PushTransportError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::CreateMidiOutput(source) | Self::CreateMidiInput(source) => Some(source),
            Self::UsbInit(source)
            | Self::UsbEnumerate(source)
            | Self::UsbDescriptor(source)
            | Self::OpenDisplay(source)
            | Self::ClaimDisplay(source)
            | Self::WriteDisplay(source) => Some(source),
            Self::SendMidi(source) => Some(source),
            Self::TaskFailed(source) => Some(source),
            _ => None,
        }
    }
}

fn build_midi_message_payload(
    port: &str,
    timestamp: u64,
    message: &[u8],
) -> Option<MidiMessagePayload> {
    if !(MIN_MIDI_MESSAGE_BYTES..=MAX_MIDI_MESSAGE_BYTES).contains(&message.len()) {
        return None;
    }

    Some(MidiMessagePayload {
        port: port.to_owned(),
        timestamp,
        data: message.to_vec(),
    })
}

trait CloseMidiConnection {
    fn close_connection(self);
}

impl CloseMidiConnection for MidiInputConnection<()> {
    fn close_connection(self) {
        self.close();
    }
}

struct MidiConnectionSlot<C> {
    generation: u64,
    connection: Option<C>,
}

impl<C> Default for MidiConnectionSlot<C> {
    fn default() -> Self {
        Self {
            generation: 0,
            connection: None,
        }
    }
}

impl<C: CloseMidiConnection> MidiConnectionSlot<C> {
    fn begin_open(slot: &Mutex<Self>) -> Result<u64, String> {
        let (open_generation, previous) = {
            let mut guard = slot.lock().map_err(|e| format!("Lock error: {e}"))?;
            guard.generation = guard.generation.wrapping_add(1);
            (guard.generation, guard.connection.take())
        };
        if let Some(conn) = previous {
            conn.close_connection();
        }
        Ok(open_generation)
    }

    fn finish_open(slot: &Mutex<Self>, open_generation: u64, connection: C) -> Result<(), String> {
        let outcome = match slot.lock() {
            Ok(mut guard) => {
                if guard.generation == open_generation {
                    guard.connection = Some(connection);
                    Ok(())
                } else {
                    Err((
                        Some(connection),
                        "MIDI input open was superseded before completion".to_owned(),
                    ))
                }
            }
            Err(e) => Err((Some(connection), format!("Lock error: {e}"))),
        };
        if let Err((Some(conn), message)) = outcome {
            conn.close_connection();
            return Err(message);
        }
        Ok(())
    }

    fn close_slot(slot: &Mutex<Self>) -> Result<bool, String> {
        let previous = {
            let mut guard = slot.lock().map_err(|e| format!("Lock error: {e}"))?;
            guard.generation = guard.generation.wrapping_add(1);
            guard.connection.take()
        };
        let had_connection = previous.is_some();
        if let Some(conn) = previous {
            conn.close_connection();
        }
        Ok(had_connection)
    }

    fn close_slot_or_poisoned(slot: &Mutex<Self>) -> bool {
        let previous = {
            let mut guard = crate::state::locked_or_poisoned(slot);
            guard.generation = guard.generation.wrapping_add(1);
            guard.connection.take()
        };
        if let Some(conn) = previous {
            conn.close_connection();
            true
        } else {
            false
        }
    }
}

/// Managed state: holds the active MIDI input connection.
#[derive(Default)]
pub struct MidiState {
    slot: Mutex<MidiConnectionSlot<MidiInputConnection<()>>>,
}

impl MidiState {
    /// Close the open input connection, answering whether there was one.
    ///
    /// This is the exit cascade's MIDI step: a poisoned lock is still read
    /// (the slot's content survives a panic elsewhere) because exit is the
    /// last chance the device handle has to be released at all, and refusing
    /// to read it would turn one panic elsewhere into a device held until the
    /// process dies.
    pub fn close_open_input(&self) -> bool {
        MidiConnectionSlot::close_slot_or_poisoned(&self.slot)
    }
}

#[cfg(all(test, unix))]
impl MidiState {
    /// Adopt an already-open connection, for tests that need a `MidiState`
    /// holding one without a physical device to open.
    pub(crate) fn with_connection_for_test(connection: MidiInputConnection<()>) -> Self {
        Self {
            slot: Mutex::new(MidiConnectionSlot {
                generation: 1,
                connection: Some(connection),
            }),
        }
    }
}

struct PushConnection {
    model: String,
    midi_input: MidiInputConnection<()>,
    midi_output: MidiOutputConnection,
    display: Option<DeviceHandle<Context>>,
}

pub struct PushState {
    connection: Arc<Mutex<Option<PushConnection>>>,
}

impl Default for PushState {
    fn default() -> Self {
        Self {
            connection: Arc::new(Mutex::new(None)),
        }
    }
}

fn is_push2_live_port(name: &str) -> bool {
    let normalized = name.to_ascii_lowercase();
    normalized.contains("ableton push 2") && !normalized.contains("user")
}

fn is_push3_user_port(name: &str) -> bool {
    let normalized = name.to_ascii_lowercase();
    normalized.contains("ableton push 3") && normalized.contains("user")
}

fn is_push_port(name: &str, model: &str) -> bool {
    if model == "push2" {
        return is_push2_live_port(name);
    }
    if model == "push3" {
        return is_push3_user_port(name);
    }
    false
}

fn unique_push_port_index(names: &[String], model: &str) -> Result<usize, PushTransportError> {
    let matching = names
        .iter()
        .enumerate()
        .filter_map(|(index, name)| is_push_port(name, model).then_some(index))
        .collect::<Vec<_>>();
    match matching.as_slice() {
        [index] => Ok(*index),
        [] => Err(PushTransportError::PortNotFound {
            model: model.to_owned(),
        }),
        _ => Err(PushTransportError::MultiplePorts {
            model: model.to_owned(),
        }),
    }
}

fn is_push2_usb_device(vendor_id: u16, product_id: u16) -> bool {
    vendor_id == PUSH2_VENDOR_ID && product_id == PUSH2_PRODUCT_ID
}

fn is_push2_display_payload_size(size: usize) -> bool {
    size == PUSH2_DISPLAY_HEADER_BYTES || size == PUSH2_DISPLAY_PAYLOAD_BYTES
}

fn open_push2_display() -> Result<DeviceHandle<Context>, PushTransportError> {
    let context = Context::new().map_err(PushTransportError::UsbInit)?;
    let devices = context
        .devices()
        .map_err(PushTransportError::UsbEnumerate)?;

    let mut matched_device = None;
    for device in devices.iter() {
        let descriptor = device
            .device_descriptor()
            .map_err(PushTransportError::UsbDescriptor)?;
        if !is_push2_usb_device(descriptor.vendor_id(), descriptor.product_id()) {
            continue;
        }

        if matched_device.is_some() {
            return Err(PushTransportError::MultipleDisplays);
        }
        matched_device = Some(device);
    }

    if let Some(device) = matched_device {
        let handle = device.open().map_err(PushTransportError::OpenDisplay)?;
        handle
            .claim_interface(PUSH2_DISPLAY_INTERFACE)
            .map_err(PushTransportError::ClaimDisplay)?;
        return Ok(handle);
    }

    Err(PushTransportError::DisplayNotFound)
}

fn close_push_connection(active: PushConnection) {
    active.midi_input.close();
    if let Some(display) = active.display {
        let _ = display.release_interface(PUSH2_DISPLAY_INTERFACE);
    }
}

async fn run_push_transport_task<Task, Output>(task: Task) -> Result<Output, PushTransportError>
where
    Task: FnOnce() -> Output + Send + 'static,
    Output: Send + 'static,
{
    tokio::task::spawn_blocking(task)
        .await
        .map_err(PushTransportError::TaskFailed)
}

fn push2_midi_payload(port: &str, timestamp: u64, message: &[u8]) -> Option<MidiMessagePayload> {
    if message.is_empty() || message.len() > PUSH2_MAX_MIDI_BYTES {
        return None;
    }
    Some(MidiMessagePayload {
        port: port.to_owned(),
        timestamp,
        data: message.to_vec(),
    })
}

fn open_push_transport_blocking(
    model: String,
    events: Arc<dyn EventSink>,
    connection: Arc<Mutex<Option<PushConnection>>>,
) -> Result<(), PushTransportError> {
    if model != "push2" && model != "push3" {
        return Err(PushTransportError::UnsupportedModel);
    }
    let mut connection = connection.lock()?;
    if let Some(active) = connection.as_ref() {
        if active.model == model {
            return Ok(());
        }
        return Err(PushTransportError::ModelConflict {
            connected: active.model.clone(),
            requested: model,
        });
    }

    let midi_output =
        MidiOutput::new("sourdaw-push-output").map_err(PushTransportError::CreateMidiOutput)?;
    let output_ports = midi_output.ports();
    let output_names = output_ports
        .iter()
        .map(|port| midi_output.port_name(port).unwrap_or_default())
        .collect::<Vec<_>>();
    let output_index = unique_push_port_index(&output_names, &model)?;
    let output_port = &output_ports[output_index];
    let midi_output = midi_output
        .connect(output_port, "sourdaw-push-output")
        .map_err(|error| PushTransportError::OpenMidiOutput(error.kind()))?;

    let midi_input =
        MidiInput::new("sourdaw-push-input").map_err(PushTransportError::CreateMidiInput)?;
    let input_ports = midi_input.ports();
    let input_names = input_ports
        .iter()
        .map(|port| midi_input.port_name(port).unwrap_or_default())
        .collect::<Vec<_>>();
    let input_index = unique_push_port_index(&input_names, &model)?;
    let input_port = &input_ports[input_index];
    let port_name = midi_input
        .port_name(input_port)
        .unwrap_or_else(|_| format!("Ableton {model}"));
    let display = if model == "push2" {
        Some(open_push2_display()?)
    } else {
        None
    };
    let midi_input = midi_input
        .connect(
            input_port,
            "sourdaw-push-input",
            move |timestamp, message, _| {
                let Some(payload) = push2_midi_payload(&port_name, timestamp, message) else {
                    return;
                };
                events.emit("push-midi-message", payload);
            },
            (),
        )
        .map_err(|error| PushTransportError::OpenMidiInput(error.kind()))?;

    *connection = Some(PushConnection {
        model,
        midi_input,
        midi_output,
        display,
    });
    Ok(())
}

pub async fn open_push_transport(
    model: String,
    events: Arc<dyn EventSink>,
    push_state: &PushState,
) -> Result<(), String> {
    let connection = Arc::clone(&push_state.connection);
    run_push_transport_task(move || open_push_transport_blocking(model, events, connection))
        .await
        .and_then(|outcome| outcome)
        .map_err(|error| error.to_string())
}

fn send_push_midi_blocking(
    bytes: Vec<u8>,
    events: Arc<dyn EventSink>,
    connection: Arc<Mutex<Option<PushConnection>>>,
) -> Result<(), PushTransportError> {
    let mut connection = connection.lock()?;
    let active = connection
        .as_mut()
        .ok_or(PushTransportError::NotConnected)?;
    let result = active
        .midi_output
        .send(&bytes)
        .map_err(PushTransportError::SendMidi);
    if result.is_err() {
        let model = active.model.clone();
        if let Some(active) = connection.take() {
            close_push_connection(active);
        }
        events.emit("push-disconnected", model);
    }
    result
}

/// Send one raw MIDI message to the connected Push.
///
/// The payload arrives as bytes the shell already unwrapped from its transport,
/// so the size rule below is the only gate and it reads the same under either
/// shell.
pub async fn send_push_midi(
    bytes: &[u8],
    events: Arc<dyn EventSink>,
    push_state: &PushState,
) -> Result<(), String> {
    if bytes.is_empty() || bytes.len() > PUSH2_MAX_MIDI_BYTES {
        return Err("Push MIDI payload has an invalid size".to_owned());
    }
    let bytes = bytes.to_vec();
    let connection = Arc::clone(&push_state.connection);
    run_push_transport_task(move || send_push_midi_blocking(bytes, events, connection))
        .await
        .and_then(|outcome| outcome)
        .map_err(|error| error.to_string())
}

fn write_push2_display_blocking(
    bytes: Vec<u8>,
    events: Arc<dyn EventSink>,
    connection: Arc<Mutex<Option<PushConnection>>>,
) -> Result<(), PushTransportError> {
    let mut connection = connection.lock()?;
    let active = connection
        .as_mut()
        .ok_or(PushTransportError::Push2NotConnected)?;
    let display = active
        .display
        .as_ref()
        .ok_or(PushTransportError::NoHostWritableDisplay)?;
    let result = display
        .write_bulk(PUSH2_DISPLAY_ENDPOINT, &bytes, PUSH2_USB_TIMEOUT)
        .map_err(PushTransportError::WriteDisplay)
        .and_then(|written| {
            if written == bytes.len() {
                return Ok(());
            }
            Err(PushTransportError::ShortDisplayWrite {
                written,
                expected: bytes.len(),
            })
        });
    if result.is_err() {
        let model = active.model.clone();
        if let Some(active) = connection.take() {
            close_push_connection(active);
        }
        events.emit("push-disconnected", model);
    }
    result
}

/// Write one Push 2 display frame chunk over USB bulk.
pub async fn write_push2_display(
    bytes: &[u8],
    events: Arc<dyn EventSink>,
    push_state: &PushState,
) -> Result<(), String> {
    if !is_push2_display_payload_size(bytes.len()) {
        return Err("Push 2 display payload has an invalid size".to_owned());
    }
    let bytes = bytes.to_vec();
    let connection = Arc::clone(&push_state.connection);
    run_push_transport_task(move || write_push2_display_blocking(bytes, events, connection))
        .await
        .and_then(|outcome| outcome)
        .map_err(|error| error.to_string())
}

fn close_push_transport_blocking(
    connection: Arc<Mutex<Option<PushConnection>>>,
) -> Result<(), PushTransportError> {
    let mut connection = connection.lock()?;
    if let Some(active) = connection.take() {
        close_push_connection(active);
    }
    Ok(())
}

pub async fn close_push_transport(push_state: &PushState) -> Result<(), String> {
    let connection = Arc::clone(&push_state.connection);
    run_push_transport_task(move || close_push_transport_blocking(connection))
        .await
        .and_then(|outcome| outcome)
        .map_err(|error| error.to_string())
}

/// The id midir reports for a port that carries no identity. CoreMIDI maps an
/// endpoint without a system-assigned unique id to `unwrap_or(0)`, so several
/// such endpoints all read "0"; an empty string means the backend had nothing
/// at all. Neither distinguishes ports, so both fall back to names.
const DEGENERATE_PORT_ID: &str = "0";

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
pub(super) fn assign_port_ids(ports: &[(String, String)]) -> Vec<String> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn midi_event_source_boundary_admits_only_standard_messages() {
        let note_on = build_midi_message_payload("Controller", 42, &[0x90, 0, 255]).unwrap();
        assert_eq!(note_on.port, "Controller");
        assert_eq!(note_on.timestamp, 42);
        assert_eq!(note_on.data, vec![0x90, 0, 255]);

        let note_off = build_midi_message_payload("Controller", 43, &[0x80, 60]).unwrap();
        assert_eq!(note_off.data, vec![0x80, 60]);

        assert!(build_midi_message_payload("Controller", 44, &[0xf0, 1, 2, 0xf7]).is_none());
        assert!(build_midi_message_payload("Controller", 45, &[0x90]).is_none());
    }

    #[test]
    fn push2_transport_boundary_selects_only_live_ports_and_exact_usb_identity() {
        assert!(is_push2_live_port("Ableton Push 2 Live Port"));
        assert!(is_push2_live_port("Ableton Push 2"));
        assert!(!is_push2_live_port("Ableton Push 2 User Port"));
        assert!(!is_push2_live_port("Ableton Push 3 Live Port"));
        assert!(is_push3_user_port("Ableton Push 3 User Port"));
        assert!(!is_push3_user_port("Ableton Push 3 Live Port"));

        assert!(is_push2_usb_device(0x2982, 0x1967));
        assert!(!is_push2_usb_device(0x2982, 0x1968));
        assert!(!is_push2_usb_device(0x1234, 0x1967));

        let unique = vec![
            "Other Controller".to_owned(),
            "Ableton Push 2 Live Port".to_owned(),
        ];
        assert_eq!(unique_push_port_index(&unique, "push2").unwrap(), 1);
        let ambiguous = vec![
            "Ableton Push 2 Live Port".to_owned(),
            "Ableton Push 2".to_owned(),
        ];
        let error = unique_push_port_index(&ambiguous, "push2").unwrap_err();
        assert!(matches!(error, PushTransportError::MultiplePorts { .. }));
        assert_eq!(
            error.to_string(),
            "Multiple Ableton push2 MIDI ports were found; connect one device"
        );
        let error = unique_push_port_index(&["Other Controller".to_owned()], "push2").unwrap_err();
        assert!(matches!(error, PushTransportError::PortNotFound { .. }));
        assert_eq!(error.to_string(), "Ableton push2 MIDI port was not found");
    }

    #[test]
    fn push2_display_boundary_accepts_only_protocol_frame_chunks() {
        assert!(is_push2_display_payload_size(16));
        assert!(is_push2_display_payload_size(160 * 2_048));
        assert!(!is_push2_display_payload_size(0));
        assert!(!is_push2_display_payload_size(17));
        assert!(!is_push2_display_payload_size(160 * 2_048 + 1));
    }

    #[test]
    fn push_transport_tasks_leave_the_calling_thread() {
        let caller = std::thread::current().id();
        let worker =
            crate::block_on_test(run_push_transport_task(|| std::thread::current().id())).unwrap();
        assert_ne!(worker, caller);
    }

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
        use midir::os::unix::VirtualOutput;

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

    #[derive(Debug)]
    struct OracleConnection {
        id: usize,
        closed: Arc<std::sync::atomic::AtomicBool>,
    }

    impl OracleConnection {
        fn new(id: usize) -> (Self, Arc<std::sync::atomic::AtomicBool>) {
            let closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
            (
                Self {
                    id,
                    closed: Arc::clone(&closed),
                },
                closed,
            )
        }
    }

    impl CloseMidiConnection for OracleConnection {
        fn close_connection(self) {
            self.closed.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    #[test]
    fn old_open_settling_after_close_slot_closes_its_connection_and_leaves_slot_empty() {
        let slot = Mutex::new(MidiConnectionSlot::<OracleConnection>::default());
        let (conn_1, closed_1) = OracleConnection::new(1);

        let gen_1 = MidiConnectionSlot::begin_open(&slot).expect("begin_open succeeds");
        assert!(!MidiConnectionSlot::close_slot(&slot).expect("close_slot succeeds"));

        let err = MidiConnectionSlot::finish_open(&slot, gen_1, conn_1)
            .expect_err("stale open must fail after close_slot");
        assert!(err.contains("superseded"));
        assert!(closed_1.load(std::sync::atomic::Ordering::SeqCst));
        assert!(slot.lock().expect("lock").connection.is_none());
    }

    #[test]
    fn old_open_settling_after_successor_open_closes_only_stale_connection_and_preserves_successor()
    {
        let slot = Mutex::new(MidiConnectionSlot::<OracleConnection>::default());
        let (conn_1, closed_1) = OracleConnection::new(1);
        let (conn_2, closed_2) = OracleConnection::new(2);

        let gen_1 = MidiConnectionSlot::begin_open(&slot).expect("begin_open 1");
        let gen_2 = MidiConnectionSlot::begin_open(&slot).expect("begin_open 2");
        MidiConnectionSlot::finish_open(&slot, gen_2, conn_2).expect("successor finish_open");

        let err = MidiConnectionSlot::finish_open(&slot, gen_1, conn_1)
            .expect_err("stale finish_open must be rejected");
        assert!(err.contains("superseded"));
        assert!(closed_1.load(std::sync::atomic::Ordering::SeqCst));
        assert!(!closed_2.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(
            slot.lock()
                .expect("lock")
                .connection
                .as_ref()
                .map(|conn| conn.id),
            Some(2)
        );
    }

    #[test]
    fn concurrent_stale_open_retires_safely_against_close_slot_and_successor_open() {
        use std::sync::atomic::Ordering;
        use std::sync::Barrier;

        // Part 1: stale open racing with close_slot
        let slot = Arc::new(Mutex::new(MidiConnectionSlot::<OracleConnection>::default()));
        let barrier_a1 = Arc::new(Barrier::new(2));
        let barrier_a2 = Arc::new(Barrier::new(2));
        let (conn_1, closed_1) = OracleConnection::new(1);

        let slot_bg = Arc::clone(&slot);
        let b1 = Arc::clone(&barrier_a1);
        let b2 = Arc::clone(&barrier_a2);
        let handle = std::thread::spawn(move || {
            let gen_1 = MidiConnectionSlot::begin_open(&slot_bg).expect("begin_open 1");
            b1.wait();
            b2.wait();
            MidiConnectionSlot::finish_open(&slot_bg, gen_1, conn_1)
        });

        barrier_a1.wait();
        assert!(!MidiConnectionSlot::close_slot(&slot).expect("close_slot"));
        barrier_a2.wait();

        let err = handle
            .join()
            .expect("thread join")
            .expect_err("stale open must fail after close_slot");
        assert!(err.contains("superseded"));
        assert!(closed_1.load(Ordering::SeqCst));
        assert!(slot.lock().expect("lock").connection.is_none());

        // Part 2: stale open racing with successor open
        let barrier_b1 = Arc::new(Barrier::new(2));
        let barrier_b2 = Arc::new(Barrier::new(2));
        let (conn_stale, closed_stale) = OracleConnection::new(10);
        let (conn_succ, closed_succ) = OracleConnection::new(20);

        let slot_bg = Arc::clone(&slot);
        let b1 = Arc::clone(&barrier_b1);
        let b2 = Arc::clone(&barrier_b2);
        let handle = std::thread::spawn(move || {
            let gen_stale = MidiConnectionSlot::begin_open(&slot_bg).expect("begin_open stale");
            b1.wait();
            b2.wait();
            MidiConnectionSlot::finish_open(&slot_bg, gen_stale, conn_stale)
        });

        barrier_b1.wait();
        let gen_succ = MidiConnectionSlot::begin_open(&slot).expect("begin_open successor");
        MidiConnectionSlot::finish_open(&slot, gen_succ, conn_succ).expect("finish_open successor");
        barrier_b2.wait();

        let err = handle
            .join()
            .expect("thread join")
            .expect_err("stale open must fail after successor");
        assert!(err.contains("superseded"));
        assert!(closed_stale.load(Ordering::SeqCst));
        assert!(!closed_succ.load(Ordering::SeqCst));
        assert_eq!(
            slot.lock()
                .expect("lock")
                .connection
                .as_ref()
                .map(|conn| conn.id),
            Some(20)
        );
    }
}
