#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use foliokite_core::Profile;
use foliokite_core::rotation::Rotation;
use foliokite_engines::document::{
    Document, forms,
    marks::Mark,
    optimize::{Analysis, Prepared, Task},
    protection::{PASSWORD_REQUIRED, Password, Permissions, WRONG_PASSWORD},
    review::{Comment, Review},
};
use foliokite_engines::document::{
    organize::{self, Batch, Inputs, Page},
    photo::Layout,
};
use serde::Serialize;
mod check;
mod desk;
mod library;
mod ocr;
mod pages;
mod reader;
mod redact;
mod signatures;

use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
use tauri::{
    AppHandle, DragDropEvent, Emitter, Manager, State,
    ipc::{Channel, Response},
};
use tauri_plugin_dialog::DialogExt;

type Result<T> = std::result::Result<T, String>;
type Flag = Arc<AtomicBool>;

#[derive(Default)]
struct Session {
    inbox: reader::Inbox,
    identities: signatures::Pending,
    locked: Mutex<Option<pages::Challenge>>,
    next: AtomicU64,
    docs: desk::Desk<Document, Prepared>,
    ocr: Mutex<Option<Arc<Mutex<ocr::Active>>>>,
    redaction: Mutex<Option<Arc<Mutex<redact::Active>>>>,
    images: Mutex<Option<Batch>>,
    dropped: Mutex<Vec<PathBuf>>,
    job: Mutex<Option<Flag>>,
    preview: Mutex<Option<Flag>>,
}

impl Session {
    fn get(&self, id: u64) -> Result<Arc<Document>> {
        self.docs
            .get(id)
            .ok_or_else(|| "This document has closed.".into())
    }
    fn prepared(&self, id: u64) -> Result<Arc<Prepared>> {
        self.docs
            .result(id)
            .ok_or_else(|| "This result has closed.".into())
    }
    fn begin(&self) -> Result<Flag> {
        let mut job = self.job.lock().unwrap();
        if job.is_some() {
            return Err("Another job is running.".into());
        }
        let cancel = Flag::default();
        *job = Some(cancel.clone());
        Ok(cancel)
    }
}

/// Where the bundled engines live. Tauri returns a \\?\ path on Windows, and
/// the engines would read its question mark as a wildcard in arguments.
fn engines(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().resource_dir().ok()?;
    Some(dunce::simplified(&dir).join("engine"))
}

fn engine(app: &AppHandle) -> Result<PathBuf> {
    let dir = engines(app).ok_or("Cannot find app resources.")?;
    let name = if cfg!(windows) { "qpdf.exe" } else { "qpdf" };
    let mut candidates = Vec::new();
    candidates.push(dir.join(name));
    #[cfg(all(target_os = "macos", debug_assertions))]
    candidates.extend([
        "/opt/homebrew/bin/qpdf".into(),
        "/usr/local/bin/qpdf".into(),
    ]);
    #[cfg(target_os = "linux")]
    candidates.push("/usr/bin/qpdf".into());
    #[cfg(all(windows, debug_assertions))]
    if let Some(programs) = std::env::var_os("ProgramFiles") {
        candidates.push(PathBuf::from(programs).join("qpdf/bin/qpdf.exe"));
    }
    candidates.into_iter().find(|p| p.is_file()).ok_or_else(|| {
        "The PDF engine is missing. Reinstall FolioKite and check the installation.".into()
    })
}

#[tauri::command]
async fn page(session: State<'_, Session>, id: u64, number: u32) -> Result<Response> {
    let doc = session.docs.find(id);
    let result = match doc {
        Some(_) => None,
        None => Some(session.prepared(id)?),
    };
    let cancel = Flag::default();
    if let Some(prev) = session.preview.lock().unwrap().replace(cancel.clone()) {
        prev.store(true, Ordering::Relaxed);
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || match result {
        Some(output) => output.pdf.preview(number, &cancel),
        None => doc
            .ok_or("This document has closed.")?
            .preview(number, &cancel),
    })
    .await
    .map_err(|_| "Preview unavailable.")??;
    Ok(Response::new(bytes))
}

#[tauri::command]
fn close_pdf(session: State<Session>, library: State<library::Library>, id: u64) {
    if session.docs.close(id) {
        library.left(id);
        session
            .identities
            .lock()
            .unwrap()
            .take_if(|(key, _)| *key == id);
        if let Some(flag) = session.preview.lock().unwrap().take() {
            flag.store(true, Ordering::Relaxed);
        }
    }
}

#[tauri::command]
fn set_dirty(session: State<Session>, id: u64, dirty: bool) {
    session.docs.set_dirty(id, dirty);
}

#[tauri::command]
fn cancel_job(session: State<Session>) {
    if let Some(job) = session.job.lock().unwrap().as_ref() {
        job.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
async fn analyze_pdf(session: State<'_, Session>, id: u64) -> Result<Analysis> {
    let doc = session.get(id)?;
    let cancel = session.begin()?;
    let result = tauri::async_runtime::spawn_blocking(move || doc.analyze(&cancel)).await;
    session.job.lock().unwrap().take();
    result.map_err(|_| "Couldn’t analyze this PDF.")?
}

#[derive(Serialize)]
struct Output {
    id: u64,
    bytes: u64,
    profile: Option<Profile>,
    limit: Option<u64>,
}

#[tauri::command]
async fn prepare_pdf(
    session: State<'_, Session>,
    id: u64,
    plan: Rotation,
    task: Task,
    smaller_than: Option<u64>,
    progress: Channel<String>,
) -> Result<Output> {
    let doc = session.get(id)?;
    let previous = smaller_than
        .map(|key| session.prepared(key).map(|r| r.pdf.bytes))
        .transpose()?;
    let cancel = session.begin()?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        doc.prepare(task, &plan, &cancel, |s| {
            let _ = progress.send(s.into());
        })
    })
    .await;
    let mut job = session.job.lock().unwrap();
    let flag = job.take().unwrap();
    let r = result.map_err(|_| "Couldn’t process this PDF.")??;
    session.get(id)?;
    if flag.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    if previous.is_some_and(|bytes| r.pdf.bytes >= bytes) {
        return Err("This setting didn’t save more space. Kept your previous result.".into());
    }
    let result = session.next.fetch_add(1, Ordering::Relaxed);
    let info = Output {
        id: result,
        bytes: r.pdf.bytes,
        profile: r.profile,
        limit: r.limit,
    };
    session.docs.set_result(id, result, Arc::new(r));
    Ok(info)
}

#[tauri::command]
fn discard_result(session: State<Session>, id: u64) {
    session.docs.discard(id);
}

#[derive(Serialize)]
struct Saved {
    #[serde(rename = "printId", skip_serializing_if = "Option::is_none")]
    print_id: Option<u64>,
    name: String,
    bytes: u64,
}

#[tauri::command]
async fn save_copy(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    plan: Rotation,
    result_id: Option<u64>,
    progress: Channel<String>,
) -> Result<Option<Saved>> {
    write_copy(
        app,
        session,
        id,
        plan,
        CopyMode::Normal(result_id),
        progress,
    )
    .await
}

#[tauri::command]
async fn protect_copy(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    plan: Rotation,
    password: Password,
    progress: Channel<String>,
) -> Result<Option<Saved>> {
    write_copy(
        app,
        session,
        id,
        plan,
        CopyMode::Protect(password),
        progress,
    )
    .await
}

#[tauri::command]
async fn save_form(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    changes: forms::Changes,
    progress: Channel<String>,
) -> Result<Option<Saved>> {
    write_copy(
        app,
        session,
        id,
        Rotation::default(),
        CopyMode::Form(changes),
        progress,
    )
    .await
}

#[tauri::command]
async fn save_marks(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    plan: Rotation,
    marks: Vec<Mark>,
    progress: Channel<String>,
) -> Result<Option<Saved>> {
    write_copy(app, session, id, plan, CopyMode::Marks(marks), progress).await
}

#[tauri::command]
async fn pdf_comments(session: State<'_, Session>, id: u64) -> Result<Vec<Comment>> {
    let doc = session.get(id)?;
    let comments =
        tauri::async_runtime::spawn_blocking(move || doc.comments(&AtomicBool::new(false)))
            .await
            .map_err(|_| "Comments unavailable.")??;
    session.get(id)?;
    Ok(comments)
}

#[tauri::command]
async fn save_review(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    plan: Rotation,
    review: Review,
    progress: Channel<String>,
) -> Result<Option<Saved>> {
    write_copy(app, session, id, plan, CopyMode::Review(review), progress).await
}

enum CopyMode {
    Review(Review),
    Marks(Vec<Mark>),
    Form(forms::Changes),
    Normal(Option<u64>),
    Protect(Password),
}

async fn write_copy(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    plan: Rotation,
    mode: CopyMode,
    progress: Channel<String>,
) -> Result<Option<Saved>> {
    let doc = session.get(id)?;
    if matches!(mode, CopyMode::Form(_)) {
        if doc.form.is_none() {
            return Err("This form can’t be edited.".into());
        }
    } else {
        doc.editable()?;
    }
    let prepared = match &mode {
        CopyMode::Normal(Some(id)) => Some(session.prepared(*id)?),
        _ => None,
    };
    let redacted = prepared.as_ref().is_some_and(|p| p.pdf.is_redacted_copy());
    let cancel = session.begin()?;
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<Option<Saved>> {
        let base = doc
            .name
            .get(..doc.name.len().saturating_sub(4))
            .unwrap_or("PDF");
        let suffix = if matches!(mode, CopyMode::Form(_) | CopyMode::Marks(_)) {
            "filled"
        } else if let CopyMode::Review(review) = &mode {
            if review.flatten {
                "flattened"
            } else {
                "reviewed"
            }
        } else if matches!(mode, CopyMode::Protect(_)) {
            "protected"
        } else if prepared
            .as_ref()
            .is_some_and(|p| p.pdf.is_searchable_copy())
        {
            "searchable"
        } else if redacted {
            "redacted"
        } else {
            "copy"
        };
        let Some(file) = app
            .dialog()
            .file()
            .add_filter("PDF", &["pdf"])
            .set_file_name(format!("{base}-{suffix}.pdf"))
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let mut dest = file.into_path().map_err(|_| "Choose a local folder.")?;
        if dest.extension().is_none() {
            dest.set_extension("pdf");
        }
        let mut print_id = None;
        let bytes = if matches!(
            mode,
            CopyMode::Form(_) | CopyMode::Marks(_) | CopyMode::Review(_)
        ) {
            let report = |s: &str| {
                let _ = progress.send(s.into());
            };
            let bytes = match &mode {
                CopyMode::Form(changes) => doc.fill_form(changes, &dest, &cancel, report)?,
                CopyMode::Review(review) => {
                    doc.review_copy(review, &plan, &dest, &cancel, report)?
                }
                CopyMode::Marks(marks) => doc.mark_copy(marks, &plan, &dest, &cancel, report)?,
                _ => unreachable!(),
            };
            // Print only from the verified saved file, never from a stale original.
            let state = app.state::<Session>();
            if let Ok(binary) = engine(&app)
                && let Ok(copy) = Document::open_reader(binary, dest.clone(), &cancel)
                && (if matches!(mode, CopyMode::Form(_)) {
                    copy.form.is_some()
                } else {
                    copy.editable().is_ok()
                })
                && copy.bytes == bytes
                && copy.pages == doc.pages
                && state.get(id).is_ok()
            {
                let key = state.next.fetch_add(1, Ordering::Relaxed);
                state.docs.release_added(id);
                state.docs.add(id, [(key, Arc::new(copy))]);
                print_id = Some(key);
            }
            bytes
        } else if let CopyMode::Protect(password) = mode {
            doc.protect(&plan, password, &dest, &cancel, |s| {
                let _ = progress.send(s.into());
            })?
        } else if let Some(output) = prepared {
            let _ = progress.send("Saving checked copy".into());
            output.save(&doc, &dest, &cancel)?
        } else {
            doc.copy(&plan, &dest, &cancel, |s| {
                let _ = progress.send(s.to_string());
            })?
        };
        // Bookmarks take their names from headings, which can be what was removed.
        if !redacted {
            app.state::<library::Library>().copied(id, &dest);
        }
        Ok(Some(Saved {
            print_id,
            name: dest
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            bytes,
        }))
    })
    .await;
    session.job.lock().unwrap().take();
    result.map_err(|_| "Couldn’t save this PDF.")?
}

/// The usual Mac menu, but ⌘W closes a tab. Tauri's own menu closes the window.
#[cfg(target_os = "macos")]
fn mac_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};
    let menu = Menu::default(app)?;
    for item in menu.items()? {
        let MenuItemKind::Submenu(sub) = item else {
            continue;
        };
        let name = sub.text()?;
        if name != "File" && name != "Window" {
            continue;
        }
        for entry in sub.items()? {
            if let MenuItemKind::Predefined(p) = &entry
                && p.text()?.starts_with("Close")
            {
                sub.remove(p)?;
            }
        }
        if name == "File" {
            for (at, (id, text, keys)) in [
                ("open", "Open…", "Cmd+O"),
                ("close", "Close Tab", "Cmd+W"),
                ("window", "Close Window", "Cmd+Shift+W"),
            ]
            .into_iter()
            .enumerate()
            {
                sub.insert(&MenuItem::with_id(app, id, text, true, Some(keys))?, at)?;
            }
            sub.insert(&PredefinedMenuItem::separator(app)?, 1)?;
        }
    }
    Ok(menu)
}

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(mac_menu).on_menu_event(|app, event| {
        let Some(window) = app.get_webview_window("main") else {
            return;
        };
        let _ = match event.id().as_ref() {
            name @ ("open" | "close") => window.emit("menu", name),
            "window" => window.close(),
            _ => Ok(()),
        };
    });
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    let builder = if std::env::args_os()
        .nth(1)
        .is_some_and(|s| s == "--check-install")
    {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            reader::receive(app, reader::arguments(args, std::path::Path::new(&cwd)));
        }))
    };
    builder
        .plugin(tauri_plugin_dialog::init())
        .manage(Session::default())
        .manage(library::Library::default())
        .setup(|app| {
            let dir = app
                .path()
                .app_cache_dir()
                .ok()
                .and_then(|cache| foliokite_engines::document::workspace::start(&cache).ok());
            if std::env::args_os()
                .nth(1)
                .is_some_and(|s| s == "--check-install")
            {
                let report = check::check(app.handle());
                println!("{report:?}");
                drop(dir);
                std::process::exit(if report.passed() { 0 } else { 1 });
            }
            app.state::<library::Library>().load(app.handle());
            if let Ok(cwd) = std::env::current_dir() {
                app.state::<Session>()
                    .inbox
                    .push(reader::arguments(std::env::args_os(), &cwd));
            }
            app.manage(Mutex::new(dir));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(drag) = event {
                let action = match drag {
                    DragDropEvent::Enter { .. } => "enter",
                    DragDropEvent::Leave => "leave",
                    DragDropEvent::Drop { paths, .. } => {
                        *window.state::<Session>().dropped.lock().unwrap() = paths.clone();
                        "drop"
                    }
                    _ => return,
                };
                let _ = window.emit("pdf-drag", action);
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let session = window.state::<Session>();
                if session.job.lock().unwrap().is_some() {
                    api.prevent_close();
                    let _ = window.emit("job-active", ());
                } else if let unsaved @ 1.. = session.docs.unsaved() {
                    api.prevent_close();
                    let target = window.clone();
                    window
                        .dialog()
                        .message(if unsaved > 1 {
                            format!("Discard unsaved changes in {unsaved} files?")
                        } else {
                            "Discard unsaved changes?".into()
                        })
                        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom(
                            "Discard".into(),
                            "Keep editing".into(),
                        ))
                        .show(move |discard| {
                            if discard && target.state::<Session>().job.lock().unwrap().is_none() {
                                let _ = target.destroy();
                            }
                        });
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            check::check_installation,
            library::library_list,
            library::library_enter,
            library::library_page,
            library::library_bookmarks,
            library::library_forget,
            library::library_keep,
            reader::pending_pdfs,
            reader::read_range,
            reader::pdf_outline,
            reader::visit_link,
            reader::print_reader,
            ocr::ocr_begin,
            ocr::ocr_page,
            ocr::ocr_feed,
            ocr::ocr_finish,
            ocr::ocr_abort,
            ocr::ocr_words,
            redact::redact_begin,
            redact::redact_page,
            redact::redact_feed,
            redact::redact_finish,
            redact::redact_abort,
            analyze_pdf,
            prepare_pdf,
            discard_result,
            pages::open_pdf,
            pages::unlock_pdf,
            pages::forget_challenge,
            pages::lock_pdf,
            protect_copy,
            save_form,
            save_marks,
            signatures::verify_signatures,
            signatures::digital_ids,
            signatures::sign_pdf,
            save_review,
            pdf_comments,
            pages::layout_images,
            pages::export_pages,
            pages::start_images,
            pages::image_page,
            pages::write_image,
            pages::finish_images,
            pages::release_added,
            page,
            close_pdf,
            cancel_job,
            save_copy,
            set_dirty
        ])
        .build(tauri::generate_context!())
        .expect("FolioKite could not start")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = &event {
                reader::receive(
                    app,
                    urls.iter().filter_map(|u| u.to_file_path().ok()).collect(),
                )
            }
            if let tauri::RunEvent::ExitRequested {
                api, code: None, ..
            } = &event
            {
                let session = app.state::<Session>();
                if let Some(window) = app.get_webview_window("main")
                    && (session.job.lock().unwrap().is_some() || session.docs.unsaved() > 0)
                {
                    api.prevent_exit();
                    let _ = window.close();
                }
            }
            if matches!(event, tauri::RunEvent::Exit) {
                let session = app.state::<Session>();
                session.ocr.lock().unwrap().take();
                session.docs.clear();
                app.state::<Mutex<Option<foliokite_engines::document::workspace::SessionDir>>>()
                    .lock()
                    .unwrap()
                    .take();
            }
        });
}
