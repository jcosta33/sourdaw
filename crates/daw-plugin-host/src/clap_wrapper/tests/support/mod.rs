//! Shared CLAP wrapper test fixtures, grouped by the protocol or role they fake.

use super::*;

mod editor_fixtures;
mod layout_fixtures;
mod lifecycle_fixtures;
mod note_fixtures;
mod parameter_fixtures;
mod processing_fixtures;
mod wrapper;
mod write_fixtures;

pub(crate) use editor_fixtures::*;
pub(crate) use layout_fixtures::*;
pub(crate) use lifecycle_fixtures::*;
pub(crate) use note_fixtures::*;
pub(crate) use parameter_fixtures::*;
pub(crate) use processing_fixtures::*;
pub(crate) use wrapper::*;
pub(crate) use write_fixtures::*;
