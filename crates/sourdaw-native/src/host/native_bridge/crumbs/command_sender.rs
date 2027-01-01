//! Control-side command ring producer and pad audition receipt reservation.

use super::take::NativeCrumbsCommand;
use daw_dsp::crumbs::types::CrumbsCommand;
use std::sync::atomic::{AtomicU32, Ordering};

/// The Crumbs command ring had no free slot, so the command was not queued.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CrumbsCommandQueueFull;

impl std::fmt::Display for CrumbsCommandQueueFull {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Command queue full")
    }
}

impl std::error::Error for CrumbsCommandQueueFull {}

/// Why a pad audition was not started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PadAuditionError {
    /// No room for the audition and the release it reserves.
    QueueFull(CrumbsCommandQueueFull),
    /// Every audition receipt id has been issued.
    IdsExhausted,
}

impl std::fmt::Display for PadAuditionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::QueueFull(full) => full.fmt(f),
            Self::IdsExhausted => f.write_str("Crumbs pad audition ids exhausted"),
        }
    }
}

impl std::error::Error for PadAuditionError {}

static LAST_PAD_AUDITION_ID: AtomicU32 = AtomicU32::new(0);

/// The control-side producer for one attached slot. Each accepted pad audition
/// reserves one entry of this FIFO until its release is written.
pub struct CrumbsCommandSender {
    producer: rtrb::Producer<NativeCrumbsCommand>,
    held_auditions: Vec<u32>,
}

impl CrumbsCommandSender {
    pub fn new(producer: rtrb::Producer<NativeCrumbsCommand>) -> Self {
        Self {
            producer,
            held_auditions: Vec::new(),
        }
    }

    pub fn push(&mut self, command: CrumbsCommand) -> Result<(), CrumbsCommandQueueFull> {
        self.push_native(NativeCrumbsCommand::Engine(command))
    }

    pub fn push_native(
        &mut self,
        command: NativeCrumbsCommand,
    ) -> Result<(), CrumbsCommandQueueFull> {
        if self.producer.slots() <= self.held_auditions.len() {
            return Err(CrumbsCommandQueueFull);
        }
        self.producer
            .push(command)
            .map_err(|_| CrumbsCommandQueueFull)
    }

    pub fn start_pad_audition(&mut self, note: u8, velocity: u8) -> Result<u32, PadAuditionError> {
        if self.producer.slots() < self.held_auditions.len() + 2 {
            return Err(PadAuditionError::QueueFull(CrumbsCommandQueueFull));
        }

        // Receipts must never alias after a slot with the same instance id
        // is attached, so stop issuing them when the counter is exhausted.
        let previous = LAST_PAD_AUDITION_ID
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |previous| {
                previous.checked_add(1)
            })
            .map_err(|_| PadAuditionError::IdsExhausted)?;
        let audition_id = previous + 1;
        self.push(CrumbsCommand::PadAuditionOn {
            note,
            velocity,
            audition_id,
        })
        .map_err(PadAuditionError::QueueFull)?;
        self.held_auditions.push(audition_id);
        Ok(audition_id)
    }

    pub fn release_pad_audition(&mut self, audition_id: u32) -> Result<(), CrumbsCommandQueueFull> {
        let Some(index) = self.held_auditions.iter().position(|id| *id == audition_id) else {
            return Ok(());
        };
        // This sender is the only producer, and its other writes can never
        // occupy the capacity reserved for an active audition's release.
        self.producer
            .push(NativeCrumbsCommand::Engine(CrumbsCommand::PadAuditionOff {
                audition_id,
            }))
            .map_err(|_| CrumbsCommandQueueFull)?;
        self.held_auditions.swap_remove(index);
        Ok(())
    }

    #[cfg(test)]
    pub fn slots(&self) -> usize {
        self.producer.slots()
    }

    #[cfg(test)]
    pub fn capacity(&self) -> usize {
        self.producer.buffer().capacity()
    }
}
