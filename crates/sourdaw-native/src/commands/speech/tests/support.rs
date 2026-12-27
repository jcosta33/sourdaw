use super::super::sensitive::{EraseOwnedOutput, EraseSlots, ResetRetainedState};
use std::{cell::Cell, rc::Rc};

pub(super) struct ResetProbe(pub(super) Rc<Cell<bool>>);

impl ResetRetainedState for ResetProbe {
    fn reset_retained_state(&mut self) {
        self.0.set(true);
    }
}

pub(super) struct EraseOutputProbe(pub(super) Rc<Cell<bool>>);

impl EraseOwnedOutput for EraseOutputProbe {
    fn erase_owned_output(&mut self) {
        self.0.set(true);
    }
}

pub(super) struct EraseSlotsProbe(pub(super) Rc<Cell<bool>>);

impl EraseSlots for EraseSlotsProbe {
    fn erase_slots(&mut self) {
        self.0.set(true);
    }
}

pub(super) const SPEECH_SOURCE: &str = concat!(
    include_str!("../../speech.rs"),
    "\n",
    include_str!("../errors.rs"),
    "\n",
    include_str!("../sensitive.rs"),
    "\n",
    include_str!("../state.rs"),
    "\n",
    include_str!("../model.rs"),
    "\n",
    include_str!("../session.rs"),
    "\n",
    include_str!("../capture.rs"),
    "\n",
    include_str!("../resample.rs"),
    "\n",
    include_str!("../transcribe.rs"),
);
