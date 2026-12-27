use super::messages::MidiMessagePayload;
use super::state::{PushConnection, PushState};
use crate::events::{EventSink, EventSinkExt};
use midir::{MidiInput, MidiOutput};
use rusb::{Context, DeviceHandle, UsbContext};
use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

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
pub(crate) enum PushTransportError {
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

pub(crate) fn is_push2_live_port(name: &str) -> bool {
    let normalized = name.to_ascii_lowercase();
    normalized.contains("ableton push 2") && !normalized.contains("user")
}

pub(crate) fn is_push3_user_port(name: &str) -> bool {
    let normalized = name.to_ascii_lowercase();
    normalized.contains("ableton push 3") && normalized.contains("user")
}

pub(crate) fn is_push_port(name: &str, model: &str) -> bool {
    if model == "push2" {
        return is_push2_live_port(name);
    }
    if model == "push3" {
        return is_push3_user_port(name);
    }
    false
}

pub(crate) fn unique_push_port_index(
    names: &[String],
    model: &str,
) -> Result<usize, PushTransportError> {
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

pub(crate) fn is_push2_usb_device(vendor_id: u16, product_id: u16) -> bool {
    vendor_id == PUSH2_VENDOR_ID && product_id == PUSH2_PRODUCT_ID
}

pub(crate) fn is_push2_display_payload_size(size: usize) -> bool {
    size == PUSH2_DISPLAY_HEADER_BYTES || size == PUSH2_DISPLAY_PAYLOAD_BYTES
}

pub(crate) fn open_push2_display() -> Result<DeviceHandle<Context>, PushTransportError> {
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

pub(crate) fn close_push_connection(active: PushConnection) {
    active.midi_input.close();
    if let Some(display) = active.display {
        let _ = display.release_interface(PUSH2_DISPLAY_INTERFACE);
    }
}

pub(crate) async fn run_push_transport_task<Task, Output>(
    task: Task,
) -> Result<Output, PushTransportError>
where
    Task: FnOnce() -> Output + Send + 'static,
    Output: Send + 'static,
{
    tokio::task::spawn_blocking(task)
        .await
        .map_err(PushTransportError::TaskFailed)
}

pub(crate) fn push2_midi_payload(
    port: &str,
    timestamp: u64,
    message: &[u8],
) -> Option<MidiMessagePayload> {
    if message.is_empty() || message.len() > PUSH2_MAX_MIDI_BYTES {
        return None;
    }
    Some(MidiMessagePayload {
        port: port.to_owned(),
        timestamp,
        data: message.to_vec(),
    })
}

pub(crate) fn open_push_transport_blocking(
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

pub(crate) fn send_push_midi_blocking(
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

pub(crate) fn write_push2_display_blocking(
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

pub(crate) fn close_push_transport_blocking(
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
