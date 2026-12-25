//! Portage de `src/core/rules.js` : regles Mojang (OS, architecture, options).

use serde_json::Value;

/// Nom d'OS au sens des metadonnees Mojang.
pub fn os_name() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "osx"
    } else {
        "linux"
    }
}

/// `process.arch` de Node, ramene au vocabulaire de Mojang (x64, arm64, x86).
pub fn os_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "x86",
        a => a,
    }
}

/// Cle du manifeste des runtimes Java de Mojang.
pub fn java_platform() -> &'static str {
    let a = os_arch();
    if cfg!(windows) {
        match a {
            "arm64" => "windows-arm64",
            "x86" => "windows-x86",
            _ => "windows-x64",
        }
    } else if cfg!(target_os = "macos") {
        if a == "arm64" { "mac-os-arm64" } else { "mac-os" }
    } else if a == "x86" {
        "linux-i386"
    } else {
        "linux"
    }
}

/// `os.release()` de Node : « 10.0.26300 » sous Windows.
fn os_release() -> String {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ};
        let w = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let cle = w(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion");
        let dword = |nom: &str| -> u32 {
            let nom = w(nom);
            let mut v: u32 = 0;
            let mut t = 4u32;
            // SAFETY : chaines terminees par zero, tampon de la taille annoncee.
            unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, cle.as_ptr(), nom.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&mut v as *mut u32).cast(), &mut t) };
            v
        };
        let mut buf = [0u16; 32];
        let mut t = (buf.len() * 2) as u32;
        let nom = w("CurrentBuildNumber");
        // SAFETY : idem, tampon de 32 caracteres.
        unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, cle.as_ptr(), nom.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut t) };
        let build = String::from_utf16_lossy(&buf[..buf.iter().position(|c| *c == 0).unwrap_or(0)]);
        format!("{}.{}.{}", dword("CurrentMajorVersionNumber"), dword("CurrentMinorVersionNumber"), build)
    }
    #[cfg(target_os = "linux")]
    {
        crate::linux::version_systeme()
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        String::new()
    }
}

/// La derniere regle qui correspond l'emporte ; une liste qui ne correspond a rien vaut refus.
pub fn allowed(rules: Option<&Value>, features: &serde_json::Map<String, Value>) -> bool {
    let Some(rules) = rules.and_then(Value::as_array).filter(|r| !r.is_empty()) else { return true };
    let mut verdict = false;
    for rule in rules {
        if !matches(rule, features) {
            continue;
        }
        verdict = rule["action"] == "allow";
    }
    verdict
}

fn matches(rule: &Value, features: &serde_json::Map<String, Value>) -> bool {
    if let Some(os) = rule.get("os").filter(|o| o.is_object()) {
        if let Some(n) = os["name"].as_str().filter(|n| !n.is_empty()) {
            if n != os_name() {
                return false;
            }
        }
        if let Some(a) = os["arch"].as_str().filter(|a| !a.is_empty()) {
            if a != os_arch() {
                return false;
            }
        }
        if let Some(v) = os["version"].as_str().filter(|v| !v.is_empty()) {
            if !regex::Regex::new(v).map(|r| r.is_match(&os_release())).unwrap_or(false) {
                return false;
            }
        }
    }
    if let Some(f) = rule.get("features").and_then(Value::as_object) {
        for (k, v) in f {
            if crate::magasin::vrai(features.get(k)) != crate::magasin::vrai(Some(v)) {
                return false;
            }
        }
    }
    true
}

/// Aplatit une liste d'arguments Mojang (chaines + objets a regles).
pub fn flatten_args(args: Option<&Value>, features: &serde_json::Map<String, Value>) -> Vec<String> {
    let mut out = vec![];
    for a in args.and_then(Value::as_array).into_iter().flatten() {
        if let Some(s) = a.as_str() {
            out.push(s.to_string());
            continue;
        }
        if !allowed(a.get("rules"), features) {
            continue;
        }
        match &a["value"] {
            Value::Array(l) => out.extend(l.iter().filter_map(|x| x.as_str().map(String::from))),
            Value::String(s) => out.push(s.clone()),
            _ => {}
        }
    }
    out
}

/// `os.type() + " " + os.release()` de Node, pour l'en-tete des rapports.
pub fn os_description() -> String {
    format!("{} {}", if cfg!(windows) { "Windows_NT" } else if cfg!(target_os = "linux") { "Linux" } else { std::env::consts::OS }, os_release())
}
