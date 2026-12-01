fn main() {
    #[cfg(target_os = "windows")]
    {
        let icon_path = std::path::Path::new("../icon.ico");
        if icon_path.exists() {
            println!("cargo:rerun-if-changed=../icon.ico");
            let mut res = winresource::WindowsResource::new();
            res.set_icon("../icon.ico");
            res.set("ProductName", "NOTAMS 航图态势台");
            res.set("FileDescription", "NOTAMS Aerospace Drop-Zone Console");
            if let Err(err) = res.compile() {
                println!("cargo:warning=Failed to embed Windows icon resource: {err}");
            }
        }
    }
}
