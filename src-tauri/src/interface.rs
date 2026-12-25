//! Protocole maison `hub:` qui sert l'interface (`src/renderer/`).
//!
//! Pourquoi pas le protocole `tauri:` par defaut : en phase 5, l'interface sera
//! mise a jour a chaud, depuis un bundle signe et verifie sur le disque, comme
//! `ensureUI` le fait sous Electron. Le point d'entree est deja ici : une seule
//! fonction choisit d'ou viennent les fichiers, le reste n'en sait rien.
//!
//! La CSP envoyee en en-tete est relue dans la balise <meta> de index.html :
//! les deux ne peuvent pas diverger, et c'est la meme que sous Electron.

use std::borrow::Cow;
use tauri::http::{header, Request, Response, StatusCode};
use tauri::{AppHandle, Runtime};

pub const SCHEMA: &str = "hub";

/// Origine sous laquelle WebView2 sert un protocole maison : `http://hub.localhost`.
/// Ailleurs, le schema garde son nom.
#[cfg(windows)]
pub const ORIGINE: &str = "http://hub.localhost";
#[cfg(not(windows))]
pub const ORIGINE: &str = "hub://localhost";

/// L'adresse est-elle celle de notre interface ? Compare schema, hote et port :
/// `Url::origin()` rend une origine opaque pour un schema inconnu comme `hub:`.
pub fn est_interface(u: &tauri::Url) -> bool {
    let hote = u.host_str().unwrap_or("");
    u.port().is_none() && u.username().is_empty() && format!("{}://{hote}", u.scheme()) == ORIGINE
}

pub fn adresse_accueil() -> String {
    format!("{ORIGINE}/index.html")
}

/// Fichier de l'interface, par chemin relatif deja nettoye.
///
/// Phase 0 : le bundle embarque dans l'executable (frontendDist). Phase 5 :
/// d'abord le dernier bundle verifie dans `<donnees>/ui/<build>/`, a defaut
/// celui-ci, exactement l'ordre d'`ensureUI`.
fn fichier<R: Runtime>(app: &AppHandle<R>, chemin: &str) -> Option<(Vec<u8>, String)> {
    // Un bundle d'interface verifie remplace entierement l'interface embarquee,
    // comme `loadFile(indexPath)` sous Electron : jamais un melange des deux.
    if let Some(dossier) = crate::maj::BUNDLE_UI.lock().unwrap().clone() {
        let octets = std::fs::read(dossier.join(chemin)).ok()?;
        let mime = mime_de(chemin);
        return Some((octets, mime));
    }
    let asset = app.asset_resolver().get(chemin.to_string())?;
    Some((asset.bytes, asset.mime_type))
}

fn mime_de(chemin: &str) -> String {
    match chemin.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "html" => "text/html",
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
    .to_string()
}

/// Chemin de la requete, sans `..` ni separateur Windows : rien hors du bundle.
fn chemin_sur(brut: &str) -> Option<String> {
    let decode = percent_encoding::percent_decode_str(brut).decode_utf8().ok()?;
    let mut parts = Vec::new();
    for p in decode.split('/') {
        if p.is_empty() || p == "." {
            continue;
        }
        if p == ".." || p.contains('\\') || p.contains(':') || p.contains('\0') {
            return None;
        }
        parts.push(p);
    }
    Some(if parts.is_empty() { "index.html".into() } else { parts.join("/") })
}

/// CSP de la balise <meta http-equiv="Content-Security-Policy"> de index.html.
fn csp_de(html: &[u8]) -> Option<String> {
    let texte = std::str::from_utf8(html).ok()?;
    let debut = texte.find("http-equiv=\"Content-Security-Policy\"")?;
    let reste = &texte[debut..];
    let c = reste.find("content=\"")? + "content=\"".len();
    let fin = reste[c..].find('"')?;
    Some(reste[c..c + fin].split_whitespace().collect::<Vec<_>>().join(" "))
}

fn refus(code: StatusCode) -> Response<Cow<'static, [u8]>> {
    Response::builder().status(code).body(Cow::Borrowed(&[][..])).unwrap()
}

pub fn repondre<R: Runtime>(app: &AppHandle<R>, requete: &Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    if requete.method() != tauri::http::Method::GET {
        return refus(StatusCode::METHOD_NOT_ALLOWED);
    }
    let Some(chemin) = chemin_sur(requete.uri().path()) else { return refus(StatusCode::BAD_REQUEST) };
    // WebView2 demande une icone d'onglet que file:// ne demandait pas : la
    // fenetre a deja la sienne, on repond « rien » plutot qu'une erreur en console.
    if chemin == "favicon.ico" {
        return refus(StatusCode::NO_CONTENT);
    }
    let Some((octets, mime)) = fichier(app, &chemin) else { return refus(StatusCode::NOT_FOUND) };

    let mut r = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header("X-Content-Type-Options", "nosniff")
        // Aucune page tierce ne doit pouvoir encadrer l'interface.
        .header("X-Frame-Options", "DENY")
        .header(header::CACHE_CONTROL, "no-store");
    if chemin == "index.html" {
        // Sans CSP lisible, on ne sert pas une page qui aurait acces aux commandes.
        let Some(csp) = csp_de(&octets) else { return refus(StatusCode::INTERNAL_SERVER_ERROR) };
        r = r.header("Content-Security-Policy", csp);
    }
    r.body(Cow::Owned(octets)).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chemins() {
        assert_eq!(chemin_sur("/").as_deref(), Some("index.html"));
        assert_eq!(chemin_sur("/img/a.png").as_deref(), Some("img/a.png"));
        assert_eq!(chemin_sur("/fonts/Bebas%20Neue.woff2").as_deref(), Some("fonts/Bebas Neue.woff2"));
        assert!(chemin_sur("/../config.json").is_none());
        assert!(chemin_sur("/%2e%2e/x").is_none());
        assert!(chemin_sur("/a%5c..%5cb").is_none());
        assert!(chemin_sur("/C:/Windows").is_none());
    }

    #[test]
    fn csp() {
        let html = include_bytes!("../../src/renderer/index.html");
        let c = csp_de(html).unwrap();
        assert!(c.starts_with("default-src 'none';") && c.contains("script-src 'self';"));
    }
}
