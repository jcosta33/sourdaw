//! Shared bridge test fixtures, grouped by the concern they fake.

use super::*;

mod control_fixture;
mod crumbs_fixture;
mod midi_fixture;
mod process_fixture;
mod seam_fixture;

pub(crate) use control_fixture::*;
pub(crate) use crumbs_fixture::*;
pub(crate) use midi_fixture::*;
pub(crate) use process_fixture::*;
pub(crate) use seam_fixture::*;
