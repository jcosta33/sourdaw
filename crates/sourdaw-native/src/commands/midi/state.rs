use midir::{MidiInputConnection, MidiOutputConnection};
use rusb::{Context, DeviceHandle};
use std::sync::{Arc, Mutex};

pub(crate) trait CloseMidiConnection {
    fn close_connection(self);
}

impl CloseMidiConnection for MidiInputConnection<()> {
    fn close_connection(self) {
        self.close();
    }
}

pub(crate) struct MidiConnectionSlot<C> {
    pub(crate) generation: u64,
    pub(crate) connection: Option<C>,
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
    pub(crate) fn begin_open(slot: &Mutex<Self>) -> Result<u64, String> {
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

    pub(crate) fn finish_open(
        slot: &Mutex<Self>,
        open_generation: u64,
        connection: C,
    ) -> Result<(), String> {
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

    pub(crate) fn close_slot(slot: &Mutex<Self>) -> Result<bool, String> {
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

    pub(crate) fn close_slot_or_poisoned(slot: &Mutex<Self>) -> bool {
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
    pub(crate) slot: Mutex<MidiConnectionSlot<MidiInputConnection<()>>>,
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

pub(crate) struct PushConnection {
    pub(crate) model: String,
    pub(crate) midi_input: MidiInputConnection<()>,
    pub(crate) midi_output: MidiOutputConnection,
    pub(crate) display: Option<DeviceHandle<Context>>,
}

pub struct PushState {
    pub(crate) connection: Arc<Mutex<Option<PushConnection>>>,
}

impl Default for PushState {
    fn default() -> Self {
        Self {
            connection: Arc::new(Mutex::new(None)),
        }
    }
}
