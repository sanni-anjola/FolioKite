//! Recent files, the page people stopped at, and their bookmarks. All of it is
//! in one file on this computer. The window gets names and keys, never paths,
//! and the PDFs themselves are not changed.
use super::*;
use foliokite_engines::document::fingerprint;
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::Write,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

const RECENTS: usize = 24;
const BOOKMARKS: usize = 500;
const MARKED_FILES: usize = 1000;
const TITLE: usize = 200;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(super) struct Bookmark {
    page: u32,
    title: String,
}
#[derive(Clone, Serialize, Deserialize)]
struct Recent {
    key: u64,
    path: PathBuf,
    name: String,
    pages: u32,
    page: u32,
    opened: u64,
    /// What the file contained, so that a changed file can keep its bookmarks.
    print: String,
}
#[derive(Default, Serialize, Deserialize)]
struct Marked {
    used: u64,
    list: Vec<Bookmark>,
}
#[derive(Serialize, Deserialize)]
#[serde(default)]
struct Data {
    version: u32,
    keep: bool,
    next: u64,
    recents: Vec<Recent>,
    bookmarks: BTreeMap<String, Marked>,
}
impl Default for Data {
    fn default() -> Self {
        Self {
            version: 1,
            keep: true,
            next: 1,
            recents: vec![],
            bookmarks: BTreeMap::new(),
        }
    }
}

#[derive(Serialize)]
struct Card {
    key: u64,
    name: String,
    pages: u32,
    page: u32,
    opened: u64,
}
#[derive(Serialize)]
pub(super) struct Shelf {
    keep: bool,
    items: Vec<Card>,
}
#[derive(Debug, PartialEq, Serialize)]
pub(super) struct Place {
    page: u32,
    bookmarks: Vec<Bookmark>,
}

struct Visit<'a> {
    path: Option<&'a Path>,
    name: &'a str,
    pages: u32,
    print: &'a str,
}

#[derive(Default)]
struct Store {
    /// Without a folder to write to, everything still works until the app quits.
    file: Option<PathBuf>,
    data: Data,
}

impl Store {
    fn load(file: PathBuf) -> Self {
        let data = match fs::read(&file) {
            Ok(bytes) => match serde_json::from_slice::<Data>(&bytes) {
                Ok(data) if data.version == 1 => data,
                // Keep what we can't read. It may come from a newer FolioKite.
                _ => {
                    let _ = fs::rename(&file, file.with_extension("unreadable.json"));
                    Data::default()
                }
            },
            Err(_) => Data::default(),
        };
        Self {
            file: Some(file),
            data,
        }
    }

    // Replace the file in one step, so a crash leaves the old one or the new one.
    fn save(&self) -> Result<()> {
        let Some(file) = &self.file else {
            return Ok(());
        };
        let write = || -> std::io::Result<()> {
            fs::create_dir_all(file.parent().unwrap_or(Path::new(".")))?;
            let draft = file.with_extension("new");
            let mut options = fs::OpenOptions::new();
            options.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut out = options.open(&draft)?;
            out.write_all(&serde_json::to_vec(&self.data)?)?;
            out.sync_all()?;
            drop(out);
            fs::rename(draft, file)
        };
        write().map_err(|_| "Couldn’t save this on your computer. Check the free space.".into())
    }

    fn shelf(&self) -> Shelf {
        Shelf {
            keep: self.data.keep,
            items: self
                .data
                .recents
                .iter()
                .map(|r| Card {
                    key: r.key,
                    name: r.name.clone(),
                    pages: r.pages,
                    page: r.page,
                    opened: r.opened,
                })
                .collect(),
        }
    }

    /// Put a file first in the list and tell where its reader stopped.
    fn enter(&mut self, visit: Visit, now: u64) -> (Option<u64>, Place) {
        let mut page = 1;
        let mut key = None;
        // JSON can't hold a path that is not Unicode.
        if let Some(path) = visit.path.filter(|p| p.to_str().is_some()) {
            let recents = &mut self.data.recents;
            let known = recents.iter().position(|r| r.path == path).or_else(|| {
                // The same file, moved or renamed.
                recents
                    .iter()
                    .position(|r| r.print == visit.print && !r.path.exists())
            });
            let old = known.map(|i| recents.remove(i));
            if let Some(old) = &old {
                page = old.page.clamp(1, visit.pages);
                if old.print != visit.print && old.pages == visit.pages {
                    self.carry(&old.print, visit.print, now);
                }
            }
            if self.data.keep {
                let id = old.map(|r| r.key).unwrap_or_else(|| {
                    self.data.next += 1;
                    self.data.next
                });
                key = Some(id);
                self.data.recents.insert(
                    0,
                    Recent {
                        key: id,
                        path: path.to_owned(),
                        name: visit.name.into(),
                        pages: visit.pages,
                        page,
                        opened: now,
                        print: visit.print.into(),
                    },
                );
                self.data.recents.truncate(RECENTS);
            }
        }
        let bookmarks = self
            .data
            .bookmarks
            .get_mut(visit.print)
            .map(|m| {
                m.used = now;
                m.list
                    .iter()
                    .filter(|b| b.page <= visit.pages)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        (key, Place { page, bookmarks })
    }

    fn set_bookmarks(&mut self, print: &str, pages: u32, mut list: Vec<Bookmark>, now: u64) {
        list.retain(|b| (1..=pages).contains(&b.page));
        list.sort_by_key(|b| b.page);
        list.dedup_by_key(|b| b.page);
        list.truncate(BOOKMARKS);
        for b in &mut list {
            b.title = b.title.trim().chars().take(TITLE).collect();
        }
        let all = &mut self.data.bookmarks;
        if list.is_empty() {
            all.remove(print);
            return;
        }
        all.insert(print.into(), Marked { used: now, list });
        while all.len() > MARKED_FILES {
            let oldest = all.iter().min_by_key(|(_, m)| m.used).map(|(k, _)| k);
            let Some(oldest) = oldest.cloned() else { break };
            all.remove(&oldest);
        }
    }

    /// A copy with the same pages starts with the same bookmarks.
    fn carry(&mut self, from: &str, to: &str, now: u64) -> bool {
        if self.data.bookmarks.contains_key(to) {
            return false;
        }
        let Some(list) = self.data.bookmarks.get(from).map(|m| m.list.clone()) else {
            return false;
        };
        self.set_bookmarks(to, u32::MAX, list, now);
        true
    }
}

struct Active {
    print: String,
    pages: u32,
    key: Option<u64>,
}

#[derive(Default)]
pub(super) struct Library {
    store: Mutex<Store>,
    active: Mutex<HashMap<u64, Active>>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

impl Library {
    pub(super) fn load(&self, app: &AppHandle) {
        if let Ok(dir) = app.path().app_data_dir() {
            *self.store.lock().unwrap() = Store::load(dir.join("library.json"));
        }
    }
    pub(super) fn left(&self, id: u64) {
        self.active.lock().unwrap().remove(&id);
    }
    pub(super) fn path(&self, key: u64) -> Result<PathBuf> {
        let store = self.store.lock().unwrap();
        let recent = store
            .data
            .recents
            .iter()
            .find(|r| r.key == key)
            .ok_or("This file is no longer in the list.")?;
        if !recent.path.is_file() {
            return Err(format!(
                "Can’t find {}. It was moved, renamed or deleted, or its drive is not connected.",
                recent.name
            ));
        }
        Ok(recent.path.clone())
    }
    /// Losing bookmarks in a copy must not turn a good save into an error.
    pub(super) fn copied(&self, id: u64, dest: &Path) {
        let from = match self.active.lock().unwrap().get(&id) {
            Some(active) => active.print.clone(),
            None => return,
        };
        if let Ok(to) = fingerprint(dest) {
            let mut store = self.store.lock().unwrap();
            if store.carry(&from, &to, now()) {
                let _ = store.save();
            }
        }
    }
}

#[tauri::command(async)]
pub(super) fn library_list(library: State<Library>) -> Shelf {
    library.store.lock().unwrap().shelf()
}

#[tauri::command(async)]
pub(super) fn library_enter(
    session: State<Session>,
    library: State<Library>,
    id: u64,
) -> Result<Place> {
    let doc = session
        .docs
        .original(id)
        .ok_or("This document has closed.")?;
    let print = doc.fingerprint()?;
    let mut store = library.store.lock().unwrap();
    let (key, place) = store.enter(
        Visit {
            path: doc.location(),
            name: &doc.name,
            pages: doc.pages,
            print: &print,
        },
        now(),
    );
    library.active.lock().unwrap().insert(
        id,
        Active {
            print,
            pages: doc.pages,
            key,
        },
    );
    // A list that can't be written is no reason to refuse to open the file.
    let _ = store.save();
    Ok(place)
}

#[tauri::command(async)]
pub(super) fn library_page(library: State<Library>, id: u64, page: u32) -> Result<()> {
    let key = library.active.lock().unwrap().get(&id).and_then(|a| a.key);
    let mut store = library.store.lock().unwrap();
    let Some(recent) = store.data.recents.iter_mut().find(|r| Some(r.key) == key) else {
        return Ok(());
    };
    let page = page.clamp(1, recent.pages);
    if recent.page == page {
        return Ok(());
    }
    recent.page = page;
    store.save()
}

#[tauri::command(async)]
pub(super) fn library_bookmarks(
    library: State<Library>,
    id: u64,
    bookmarks: Vec<Bookmark>,
) -> Result<()> {
    // Never hold both locks here: library_enter takes them in the other order.
    let (print, pages) = library
        .active
        .lock()
        .unwrap()
        .get(&id)
        .map(|a| (a.print.clone(), a.pages))
        .ok_or("This document has closed.")?;
    let mut store = library.store.lock().unwrap();
    store.set_bookmarks(&print, pages, bookmarks, now());
    store.save()
}

/// Forget one file, or the whole list. Bookmarks stay.
#[tauri::command(async)]
pub(super) fn library_forget(library: State<Library>, key: Option<u64>) -> Result<Shelf> {
    let mut store = library.store.lock().unwrap();
    store
        .data
        .recents
        .retain(|r| key.is_some_and(|k| k != r.key));
    store.save()?;
    Ok(store.shelf())
}

#[tauri::command(async)]
pub(super) fn library_keep(library: State<Library>, keep: bool) -> Result<Shelf> {
    let mut store = library.store.lock().unwrap();
    store.data.keep = keep;
    if !keep {
        store.data.recents.clear();
    }
    store.save()?;
    Ok(store.shelf())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn visit<'a>(path: &'a Path, print: &'a str, pages: u32) -> Visit<'a> {
        Visit {
            path: Some(path),
            name: "Book.pdf",
            pages,
            print,
        }
    }
    fn mark(page: u32, title: &str) -> Bookmark {
        Bookmark {
            page,
            title: title.into(),
        }
    }
    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("foliokite-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn remembers_places_and_bookmarks() {
        let dir = folder("library");
        let file = dir.join("deep/library.json");
        let book = dir.join("Book.pdf");
        fs::write(&book, "x").unwrap();
        let mut store = Store::load(file.clone());
        let (key, place) = store.enter(visit(&book, "a", 9), 1);
        assert_eq!((place.page, place.bookmarks.len()), (1, 0));
        store.data.recents[0].page = 7;
        store.set_bookmarks(
            "a",
            9,
            vec![
                mark(5, " Five "),
                mark(2, "Two"),
                mark(2, "Again"),
                mark(12, "No"),
            ],
            2,
        );
        store.save().unwrap();

        let mut store = Store::load(file.clone());
        let (again, place) = store.enter(visit(&book, "a", 9), 3);
        assert_eq!(key, again);
        assert_eq!(place.page, 7);
        assert_eq!(place.bookmarks, vec![mark(2, "Two"), mark(5, "Five")]);
        assert_eq!(store.data.recents.len(), 1);

        // Another app saved a change to the same file.
        let (_, place) = store.enter(visit(&book, "b", 9), 4);
        assert_eq!((place.page, place.bookmarks.len()), (7, 2));
        // With other pages, the old numbers would point to the wrong places.
        let (_, place) = store.enter(visit(&book, "c", 3), 5);
        assert_eq!((place.page, place.bookmarks.len()), (3, 0));

        // The file moved. Its entry moves along instead of showing twice.
        let moved = dir.join("Moved.pdf");
        fs::rename(&book, &moved).unwrap();
        store.enter(visit(&moved, "c", 3), 6);
        assert_eq!(store.data.recents.len(), 1);
        assert_eq!(store.data.recents[0].path, moved);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn clearing_the_list_keeps_bookmarks() {
        let mut store = Store::default();
        for i in 0..40 {
            store.enter(
                visit(Path::new(&format!("/x/{i}.pdf")), &i.to_string(), 5),
                i,
            );
        }
        assert_eq!(store.data.recents.len(), RECENTS);
        assert_eq!(store.data.recents[0].path, Path::new("/x/39.pdf"));
        let mut keys: Vec<_> = store.data.recents.iter().map(|r| r.key).collect();
        keys.dedup();
        assert_eq!(keys.len(), RECENTS);

        store.set_bookmarks("39", 5, vec![mark(4, "Four")], 50);
        assert!(store.carry("39", "copy", 51));
        assert!(!store.carry("39", "copy", 52));
        assert!(!store.carry("nothing", "other", 52));
        store.data.recents.clear();
        store.data.keep = false;
        let (key, place) = store.enter(visit(Path::new("/x/39.pdf"), "39", 5), 60);
        assert_eq!(key, None);
        assert_eq!((place.page, place.bookmarks.len()), (1, 1));
        assert!(store.data.recents.is_empty());
        // The sample has no place of its own on the disk.
        store.data.keep = true;
        let sample = Visit {
            path: None,
            name: "Alpine",
            pages: 6,
            print: "s",
        };
        assert_eq!(store.enter(sample, 61).0, None);
        assert!(store.data.recents.is_empty());

        store.set_bookmarks("39", 5, vec![], 70);
        assert!(!store.data.bookmarks.contains_key("39"));
    }

    #[test]
    fn an_unreadable_file_is_kept_aside() {
        let dir = folder("broken");
        let file = dir.join("library.json");
        for text in ["{ broken", r#"{"version":2,"recents":[]}"#] {
            fs::write(&file, text).unwrap();
            let store = Store::load(file.clone());
            assert!(store.data.recents.is_empty() && store.data.keep);
            store.save().unwrap();
            assert_eq!(
                fs::read_to_string(dir.join("library.unreadable.json")).unwrap(),
                text
            );
            assert!(Store::load(file.clone()).data.version == 1);
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
