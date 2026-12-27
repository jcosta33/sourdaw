//! Behaviour tests for the plugin scanner, grouped by what each suite observes.
//!
//! Shared filesystem and descriptor fixtures, and the fake CLAP protocol
//! harness, live under `support/` split by fixture role.

mod categories;
mod formats;
mod instance_metadata;
mod refusals;
mod support;
mod validation;
mod walk;
