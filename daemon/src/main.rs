mod store;

use std::env;
use std::error::Error;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use store::Store;
use zbus::blocking::{Connection, fdo::DBusProxy};
use zbus::fdo::{self, RequestNameFlags};
use zbus::interface;
use zbus::object_server::SignalEmitter;

const BUS_NAME: &str = "io.github.martoto.Clipfly";
const OBJECT_PATH: &str = "/io/github/martoto/Clipfly";

type Entry = (u64, u32, bool, String, String, String, String, u32, u32);

struct Clipfly(Store);

#[interface(name = "io.github.martoto.Clipfly1")]
impl Clipfly {
    fn list(&self) -> Vec<Entry> {
        let store = &self.0;
        store
            .items()
            .iter()
            .map(|it| {
                let (path, thumb) = if it.kind == store::KIND_IMAGE {
                    (path_string(store.blob_path(it)), path_string(store.thumb_path(it)))
                } else {
                    Default::default()
                };
                (it.id, it.kind, it.pinned, it.preview.clone(), it.mime.clone(), path, thumb, it.thumb_w, it.thumb_h)
            })
            .collect()
    }

    async fn add_text(&mut self, text: &str, #[zbus(signal_emitter)] emitter: SignalEmitter<'_>) -> fdo::Result<u64> {
        let (id, changed) = self.0.add_text(text).map_err(failed)?;
        notify(&emitter, changed).await?;
        Ok(id)
    }

    async fn add_image(
        &mut self,
        path: &str,
        mime: &str,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> fdo::Result<u64> {
        let (id, changed) = self.0.add_image(Path::new(path), mime).map_err(failed)?;
        notify(&emitter, changed).await?;
        Ok(id)
    }

    fn get_text(&self, id: u64) -> fdo::Result<String> {
        self.0.text(id).map_err(failed)
    }

    async fn touch(&mut self, id: u64, #[zbus(signal_emitter)] emitter: SignalEmitter<'_>) -> fdo::Result<()> {
        notify(&emitter, self.0.touch(id)).await
    }

    async fn delete(&mut self, id: u64, #[zbus(signal_emitter)] emitter: SignalEmitter<'_>) -> fdo::Result<()> {
        notify(&emitter, self.0.delete(id)).await
    }

    async fn set_pinned(
        &mut self,
        id: u64,
        pinned: bool,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> fdo::Result<()> {
        notify(&emitter, self.0.set_pinned(id, pinned)).await
    }

    async fn clear(&mut self, #[zbus(signal_emitter)] emitter: SignalEmitter<'_>) -> fdo::Result<()> {
        notify(&emitter, self.0.clear()).await
    }

    async fn set_limit(&mut self, n: u32, #[zbus(signal_emitter)] emitter: SignalEmitter<'_>) -> fdo::Result<()> {
        notify(&emitter, self.0.set_limit(n)).await
    }

    fn search(&self, query: &str) -> Vec<u64> {
        self.0.search(query)
    }

    #[zbus(signal)]
    async fn changed(emitter: &SignalEmitter<'_>) -> zbus::Result<()>;
}

async fn notify(emitter: &SignalEmitter<'_>, changed: bool) -> fdo::Result<()> {
    if changed {
        Clipfly::changed(emitter).await?;
    }
    Ok(())
}

fn failed(e: std::io::Error) -> fdo::Error {
    fdo::Error::Failed(e.to_string())
}

fn path_string(path: PathBuf) -> String {
    path.to_string_lossy().into_owned()
}

fn data_dir() -> Result<PathBuf, env::VarError> {
    let base = match env::var_os("XDG_DATA_HOME").map(PathBuf::from) {
        Some(dir) if dir.is_absolute() => dir,
        _ => Path::new(&env::var("HOME")?).join(".local/share"),
    };
    Ok(base.join("clipfly"))
}

fn run() -> Result<(), Box<dyn Error>> {
    let conn = Connection::session()?;
    // Checked before opening the store so a second instance never prunes files the first one is writing.
    if DBusProxy::new(&conn)?.name_has_owner(BUS_NAME.try_into()?)? {
        return Ok(());
    }
    let runtime = Path::new(&env::var("XDG_RUNTIME_DIR")?).join("clipfly");
    let store = Store::open(&data_dir()?, &runtime)?;
    conn.object_server().at(OBJECT_PATH, Clipfly(store))?;
    match conn.request_name_with_flags(BUS_NAME, RequestNameFlags::DoNotQueue.into()) {
        Err(zbus::Error::NameTaken) => return Ok(()),
        reply => reply?,
    };
    loop {
        std::thread::park();
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("clipflyd: {e}");
            ExitCode::FAILURE
        }
    }
}
