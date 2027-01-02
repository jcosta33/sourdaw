//! Built-in processing cores: registration, construction, queries and bodies.

pub(in crate::scheduler) mod builtin_type;
pub(in crate::scheduler) mod effects;
pub(in crate::scheduler) mod instruments;
pub(in crate::scheduler) mod parameters;
pub(in crate::scheduler) mod patch;
pub(in crate::scheduler) mod patch_precedence;
pub(in crate::scheduler) mod processing;
pub(in crate::scheduler) mod query;
pub(in crate::scheduler) mod registry;
pub(in crate::scheduler) mod resting;
pub(in crate::scheduler) mod scoring;
