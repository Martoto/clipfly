use std::collections::HashSet;
use std::ffi::OsString;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use image::ImageFormat;
use serde::{Deserialize, Serialize};

pub const KIND_TEXT: u32 = 0;
pub const KIND_IMAGE: u32 = 1;

const DEFAULT_LIMIT: u32 = 50;
const MAX_LIMIT: u32 = 500;
const MAX_TEXT: usize = 4 << 20;
const MAX_IMAGE: u64 = 32 << 20;
const PREVIEW_LINES: usize = 6;
const PREVIEW_CHARS: usize = 400;
const THUMB_W: u32 = 640;
const THUMB_H: u32 = 320;

#[derive(Serialize, Deserialize)]
pub struct Item {
    pub id: u64,
    pub kind: u32,
    pub pinned: bool,
    pub preview: String,
    pub mime: String,
    len: u64,
    pub thumb_w: u32,
    pub thumb_h: u32,
}

#[derive(Serialize, Deserialize)]
struct Index {
    next_id: u64,
    limit: u32,
    items: Vec<Item>,
}

impl Default for Index {
    fn default() -> Index {
        Index { next_id: 1, limit: DEFAULT_LIMIT, items: Vec::new() }
    }
}

pub struct Store {
    dir: PathBuf,
    runtime: PathBuf,
    index: Index,
}

impl Store {
    /// `dir` holds the history; `runtime` is the only directory `add_image` accepts files from.
    pub fn open(dir: &Path, runtime: &Path) -> io::Result<Store> {
        let mut builder = DirBuilder::new();
        builder.recursive(true).mode(0o700);
        for d in [dir.join("blobs"), dir.join("thumbs"), runtime.to_path_buf()] {
            builder.create(d)?;
        }
        let index = match fs::read(dir.join("index.json")) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(index) => index,
                Err(e) => {
                    eprintln!("clipflyd: unreadable index, starting empty: {e}");
                    set_aside(dir, &builder)?;
                    Index::default()
                }
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => Index::default(),
            Err(e) => return Err(e),
        };
        let mut store = Store { dir: dir.to_path_buf(), runtime: runtime.canonicalize()?, index };
        // Files a previous run was handed but never imported.
        remove_unreferenced(&store.runtime, &HashSet::new())?;

        let loaded = store.index.items.len();
        let mut items = std::mem::take(&mut store.index.items);
        items.retain(|it| {
            store.blob_path(it).is_file() && (it.kind != KIND_IMAGE || store.thumb_path(it).is_file())
        });
        store.index.items = items;
        store.index.limit = store.index.limit.clamp(1, MAX_LIMIT);
        let min_next = store.index.items.iter().map(|it| it.id + 1).max().unwrap_or(1);
        store.index.next_id = store.index.next_id.max(min_next);

        let names = |path: fn(&Path, &Item) -> PathBuf| -> HashSet<OsString> {
            store.index.items.iter().filter_map(|it| path(dir, it).file_name().map(Into::into)).collect()
        };
        remove_unreferenced(&dir.join("blobs"), &names(blob_path))?;
        remove_unreferenced(&dir.join("thumbs"), &names(thumb_path))?;

        if store.index.items.len() != loaded {
            store.save();
        }
        Ok(store)
    }

    /// Newest first.
    pub fn items(&self) -> &[Item] {
        &self.index.items
    }

    pub fn blob_path(&self, item: &Item) -> PathBuf {
        blob_path(&self.dir, item)
    }

    pub fn thumb_path(&self, item: &Item) -> PathBuf {
        thumb_path(&self.dir, item)
    }

    /// Returns the item id (0 if the text was ignored) and whether the list changed.
    pub fn add_text(&mut self, text: &str) -> io::Result<(u64, bool)> {
        if text.len() > MAX_TEXT || text.trim().is_empty() {
            return Ok((0, false));
        }
        if let Some(pos) = self.find_same(KIND_TEXT, text.as_bytes()) {
            return Ok(self.move_to_front(pos));
        }
        let item = Item {
            id: self.index.next_id,
            kind: KIND_TEXT,
            pinned: false,
            preview: preview(text),
            mime: "text/plain".into(),
            len: text.len() as u64,
            thumb_w: 0,
            thumb_h: 0,
        };
        write_private(&self.blob_path(&item), text.as_bytes())?;
        Ok((self.insert(item), true))
    }

    /// Consumes `path`, which must be a regular file directly inside the runtime dir.
    /// Returns the item id and whether the list changed.
    pub fn add_image(&mut self, path: &Path, mime: &str) -> io::Result<(u64, bool)> {
        let src = path.canonicalize()?;
        if src.parent() != Some(&self.runtime) || !src.metadata()?.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("{} is not a file in {}", path.display(), self.runtime.display()),
            ));
        }
        let result = self.import_image(&src, mime);
        let _ = fs::remove_file(&src);
        result
    }

    fn import_image(&mut self, src: &Path, mime: &str) -> io::Result<(u64, bool)> {
        let format = image_type(mime)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, format!("unsupported mime type {mime}")))?
            .1;
        if src.metadata()?.len() > MAX_IMAGE {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "image is larger than 32 MiB"));
        }
        let bytes = fs::read(src)?;
        if let Some(pos) = self.find_same(KIND_IMAGE, &bytes) {
            return Ok(self.move_to_front(pos));
        }
        let mut thumb = image::load_from_memory_with_format(&bytes, format).map_err(io::Error::other)?;
        // `thumbnail` would also scale up.
        if thumb.width() > THUMB_W || thumb.height() > THUMB_H {
            thumb = thumb.thumbnail(THUMB_W, THUMB_H);
        }
        let thumb = thumb.into_rgba8();
        let item = Item {
            id: self.index.next_id,
            kind: KIND_IMAGE,
            pinned: false,
            preview: String::new(),
            mime: mime.into(),
            len: bytes.len() as u64,
            thumb_w: thumb.width(),
            thumb_h: thumb.height(),
        };
        // The runtime dir is a tmpfs, so a rename into the data dir would fail anyway.
        let written = write_private(&self.blob_path(&item), &bytes).and_then(|()| {
            let mut out = BufWriter::new(create_private(&self.thumb_path(&item))?);
            thumb.write_to(&mut out, ImageFormat::Png).map_err(io::Error::other)?;
            out.flush()
        });
        if let Err(e) = written {
            remove_files(&self.dir, &item);
            return Err(e);
        }
        Ok((self.insert(item), true))
    }

    pub fn text(&self, id: u64) -> io::Result<String> {
        let item = self
            .index
            .items
            .iter()
            .find(|it| it.id == id && it.kind == KIND_TEXT)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("no text item {id}")))?;
        fs::read_to_string(self.blob_path(item))
    }

    // The mutators below return whether the list changed.

    pub fn touch(&mut self, id: u64) -> bool {
        self.position(id).is_some_and(|pos| self.move_to_front(pos).1)
    }

    pub fn delete(&mut self, id: u64) -> bool {
        let Some(pos) = self.position(id) else { return false };
        remove_files(&self.dir, &self.index.items.remove(pos));
        self.save();
        true
    }

    pub fn set_pinned(&mut self, id: u64, pinned: bool) -> bool {
        let Some(item) = self.index.items.iter_mut().find(|it| it.id == id && it.pinned != pinned) else {
            return false;
        };
        item.pinned = pinned;
        self.save();
        true
    }

    pub fn clear(&mut self) -> bool {
        let before = self.index.items.len();
        self.index.items.retain(|it| it.pinned || remove_files(&self.dir, it));
        let changed = self.index.items.len() != before;
        if changed {
            self.save();
        }
        changed
    }

    pub fn set_limit(&mut self, limit: u32) -> bool {
        self.index.limit = limit.clamp(1, MAX_LIMIT);
        let changed = self.evict();
        self.save();
        changed
    }

    pub fn search(&self, query: &str) -> Vec<u64> {
        let query = query.to_lowercase();
        self.index
            .items
            .iter()
            .filter(|it| {
                query.is_empty()
                    || it.kind == KIND_TEXT
                        && fs::read_to_string(self.blob_path(it)).is_ok_and(|t| t.to_lowercase().contains(&query))
            })
            .map(|it| it.id)
            .collect()
    }

    fn position(&self, id: u64) -> Option<usize> {
        self.index.items.iter().position(|it| it.id == id)
    }

    fn find_same(&self, kind: u32, bytes: &[u8]) -> Option<usize> {
        self.index.items.iter().position(|it| {
            it.kind == kind && it.len == bytes.len() as u64 && fs::read(self.blob_path(it)).is_ok_and(|b| b == bytes)
        })
    }

    fn move_to_front(&mut self, pos: usize) -> (u64, bool) {
        if pos > 0 {
            self.index.items[..=pos].rotate_right(1);
            self.save();
        }
        (self.index.items[0].id, pos > 0)
    }

    fn insert(&mut self, item: Item) -> u64 {
        let id = item.id;
        self.index.next_id = id + 1;
        self.index.items.insert(0, item);
        self.evict();
        self.save();
        id
    }

    /// Drops the oldest unpinned items beyond the limit.
    fn evict(&mut self) -> bool {
        let before = self.index.items.len();
        let mut room = self.index.limit;
        self.index.items.retain(|it| {
            if it.pinned {
                return true;
            }
            if room > 0 {
                room -= 1;
                return true;
            }
            remove_files(&self.dir, it)
        });
        self.index.items.len() != before
    }

    fn save(&self) {
        let tmp = self.dir.join("index.json.tmp");
        // Synced before the rename so a power cut cannot leave an empty index.
        let result = serde_json::to_vec(&self.index)
            .map_err(io::Error::other)
            .and_then(|json| {
                let mut file = create_private(&tmp)?;
                file.write_all(&json)?;
                file.sync_all()
            })
            .and_then(|()| fs::rename(&tmp, self.dir.join("index.json")));
        if let Err(e) = result {
            eprintln!("clipflyd: cannot write index: {e}");
        }
    }
}

/// File extension and decoder for a supported image mime type.
fn image_type(mime: &str) -> Option<(&'static str, ImageFormat)> {
    Some(match mime {
        "image/png" => ("png", ImageFormat::Png),
        "image/gif" => ("gif", ImageFormat::Gif),
        "image/jpeg" => ("jpg", ImageFormat::Jpeg),
        "image/webp" => ("webp", ImageFormat::WebP),
        "image/bmp" => ("bmp", ImageFormat::Bmp),
        _ => return None,
    })
}

fn blob_path(dir: &Path, item: &Item) -> PathBuf {
    // An unknown mime (hand-edited index) yields a name that never exists, so the entry is dropped on load.
    let ext = if item.kind == KIND_TEXT { "txt" } else { image_type(&item.mime).map_or("", |t| t.0) };
    dir.join(format!("blobs/{}.{ext}", item.id))
}

fn thumb_path(dir: &Path, item: &Item) -> PathBuf {
    dir.join(format!("thumbs/{}.png", item.id))
}

/// Always false, so it can end a `retain` predicate.
fn remove_files(dir: &Path, item: &Item) -> bool {
    let _ = fs::remove_file(blob_path(dir, item));
    if item.kind == KIND_IMAGE {
        let _ = fs::remove_file(thumb_path(dir, item));
    }
    false
}

fn remove_unreferenced(dir: &Path, referenced: &HashSet<OsString>) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if !referenced.contains(&entry.file_name()) {
            let _ = fs::remove_file(entry.path());
        }
    }
    Ok(())
}

/// Moves a history whose index cannot be read into `unreadable-<time>/`, where it is
/// never pruned, and leaves empty directories in its place.
fn set_aside(dir: &Path, builder: &DirBuilder) -> io::Result<()> {
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
    let aside = dir.join(format!("unreadable-{stamp}"));
    builder.create(&aside)?;
    for name in ["index.json", "blobs", "thumbs"] {
        fs::rename(dir.join(name), aside.join(name))?;
    }
    builder.create(dir.join("blobs"))?;
    builder.create(dir.join("thumbs"))
}

fn create_private(path: &Path) -> io::Result<File> {
    OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)
}

fn write_private(path: &Path, data: &[u8]) -> io::Result<()> {
    create_private(path)?.write_all(data)
}

fn preview(text: &str) -> String {
    let mut out = String::new();
    let mut lines = 1;
    let mut count = 0;
    let mut chars = text.trim().chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' && chars.peek() == Some(&'\n') {
            continue;
        }
        if c == '\n' {
            if lines == PREVIEW_LINES {
                break;
            }
            lines += 1;
        }
        out.push(c);
        count += 1;
        if count == PREVIEW_CHARS {
            break;
        }
    }
    out.truncate(out.trim_end().len());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dirs(PathBuf);

    impl Dirs {
        fn new(name: &str) -> Dirs {
            let root = std::env::temp_dir().join(format!("clipfly-test-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            Dirs(root)
        }

        fn store(&self) -> Store {
            Store::open(&self.0.join("data"), &self.0.join("runtime")).unwrap()
        }
    }

    impl Drop for Dirs {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn ids(store: &Store) -> Vec<u64> {
        store.items().iter().map(|it| it.id).collect()
    }

    #[test]
    fn dedupe_moves_to_front_and_keeps_pin() {
        let dirs = Dirs::new("dedupe");
        let mut store = dirs.store();
        let (a, _) = store.add_text("a").unwrap();
        let (b, _) = store.add_text("b").unwrap();
        store.set_pinned(a, true);
        assert_eq!(store.add_text("a").unwrap(), (a, true));
        assert_eq!(ids(&store), [a, b]);
        assert!(store.items()[0].pinned);
        assert_eq!(store.add_text("a").unwrap(), (a, false));
    }

    #[test]
    fn eviction_skips_pinned() {
        let dirs = Dirs::new("evict");
        let mut store = dirs.store();
        store.set_limit(2);
        let (a, _) = store.add_text("a").unwrap();
        store.set_pinned(a, true);
        let (b, _) = store.add_text("b").unwrap();
        let (c, _) = store.add_text("c").unwrap();
        let (d, _) = store.add_text("d").unwrap();
        assert_eq!(ids(&store), [d, c, a]);
        assert!(store.text(b).is_err());
        assert_eq!(fs::read_dir(dirs.0.join("data/blobs")).unwrap().count(), 3);
    }

    #[test]
    fn clear_keeps_pinned() {
        let dirs = Dirs::new("clear");
        let mut store = dirs.store();
        let (a, _) = store.add_text("a").unwrap();
        store.add_text("b").unwrap();
        store.set_pinned(a, true);
        assert!(store.clear());
        assert_eq!(ids(&store), [a]);
        assert!(!store.clear());
    }

    #[test]
    fn reload_restores_order_and_pins() {
        let dirs = Dirs::new("reload");
        let mut store = dirs.store();
        let (a, _) = store.add_text("a").unwrap();
        let (b, _) = store.add_text("b").unwrap();
        let (c, _) = store.add_text("c").unwrap();
        store.set_pinned(b, true);
        store.touch(a);
        drop(store);

        let mut store = dirs.store();
        assert_eq!(ids(&store), [a, c, b]);
        assert_eq!(store.items().iter().map(|it| it.pinned).collect::<Vec<_>>(), [false, false, true]);
        assert_eq!(store.text(c).unwrap(), "c");
        assert!(store.add_text("d").unwrap().0 > c);
    }

    #[test]
    fn unreadable_index_is_set_aside_not_pruned() {
        let dirs = Dirs::new("unreadable");
        let mut store = dirs.store();
        let (a, _) = store.add_text("keep me").unwrap();
        drop(store);
        fs::write(dirs.0.join("data/index.json"), b"").unwrap();

        let store = dirs.store();
        assert!(store.items().is_empty());
        let aside = fs::read_dir(dirs.0.join("data"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| path.file_name().unwrap().to_string_lossy().starts_with("unreadable-"))
            .unwrap();
        assert_eq!(fs::read_to_string(aside.join(format!("blobs/{a}.txt"))).unwrap(), "keep me");
    }

    #[test]
    fn add_image_rejects_path_outside_runtime_dir() {
        let dirs = Dirs::new("outside");
        let mut store = dirs.store();
        let outside = dirs.0.join("outside.png");
        fs::write(&outside, b"not consumed").unwrap();
        assert!(store.add_image(&outside, "image/png").is_err());
        let nested = dirs.0.join("runtime/sub/nested.png");
        fs::create_dir(nested.parent().unwrap()).unwrap();
        fs::write(&nested, b"not consumed").unwrap();
        assert!(store.add_image(&nested, "image/png").is_err());
        assert!(outside.exists() && nested.exists());
        assert!(store.items().is_empty());
    }
}
