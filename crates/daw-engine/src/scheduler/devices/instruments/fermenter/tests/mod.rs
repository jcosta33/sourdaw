//! Tests for this built-in body, grouped by its render and control subjects.

mod fixtures;
mod notes;
mod params;
mod render;
#[cfg(debug_assertions)]
mod alloc_guards;

use super::*;
use fixtures::*;
