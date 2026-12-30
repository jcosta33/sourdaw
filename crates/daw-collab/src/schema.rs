//! Root-document key names for the native Automerge project bundle.
//!
//! This file owns the **root** document's field names only — the keys
//! `DocumentStore` writes when it creates a project. Track, arrangement, and
//! automation field names are TypeScript-owned: the `trackStore`,
//! `arrangementStore`, and `automationStore` stores shape the root `tracks`,
//! `arrangements`, and `automation` slots through their `TrackStoreState`,
//! `ArrangementStoreState`, and `AutomationStoreState` types. The portable
//! project-data shape is defined by `ProjectData` and its `ProjectAutomation`:
//! `serializeArrangementTracks` / `hydrateArrangementTracks` map its track and
//! clip fields, while `captureProjectSnapshot` /
//! `hydrateArrangementStoreFromProjectData` write and read its automation.
//! Rust mirrors none of those field names: a Rust copy would be a second
//! definition that nothing ties to the TypeScript owners, so a rename on either
//! side would keep compiling and surface only when a user opens a shared
//! project and finds fields missing.
//!
//! A constant belongs here when native Rust code writes or reads that key. Add
//! nothing on speculation.

/// Unique identifier for an Automerge document in the multi-document model.
pub type DocId = String;

/// Top-level key in the root Automerge document.
pub const KEY_PROJECT: &str = "project";

pub const KEY_ID: &str = "id";
pub const KEY_NAME: &str = "name";
pub const KEY_SAMPLE_RATE: &str = "sampleRate";
pub const KEY_CREATED_AT: &str = "createdAt";
pub const KEY_UPDATED_AT: &str = "updatedAt";

/// Project track state.
pub const KEY_TRACKS: &str = "tracks";

/// Routing configuration.
pub const KEY_ROUTING: &str = "routing";

/// Map of connection ID → connection data.
pub const KEY_CONNECTIONS: &str = "connections";

/// Project markers and arrangement sections.
pub const KEY_MARKERS: &str = "markers";

/// Map of asset hash → asset metadata
pub const KEY_ASSETS: &str = "assets";

/// Transport configuration (persisted subset)
pub const KEY_TRANSPORT: &str = "transport";

/// Tempo map entries
pub const KEY_TEMPO_MAP: &str = "tempoMap";

/// Time signature map entries
pub const KEY_TIME_SIGNATURE_MAP: &str = "timeSignatureMap";

/// The root document's complete id — not a namespace prefix. Other document ids
/// are independent identifiers, so only this exact value names the root.
pub const DOC_PREFIX_ROOT: &str = "root";
