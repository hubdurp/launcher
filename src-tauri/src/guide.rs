//! Portage de `fromError` (src/core/guide.js) : une erreur traduite pour le
//! joueur, avec l'action qui a le plus de chances de regler le probleme.
//! Les plantages du jeu (`fromCrash`) viennent avec le lancement, en phase 2.

use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

fn g(title: &str, text: &str, action: Option<&str>) -> Value {
    json!({ "title": title, "text": text, "action": action })
}

pub fn from_error(msg: &str) -> Value {
    static CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(E[A-Z]{3,})\b").unwrap());
    static PAS_DE_REPONSE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)ne repond pas|sans reponse").unwrap());
    static EXPIRE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)Session .*expir|reconnectez").unwrap());
    static INACCESSIBLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)Instance inaccessible").unwrap());
    static RESEAU: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)fetch failed|network|socket|timeout|aborted|HTTP 5\d\d").unwrap());
    static CORROMPU: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)hash .*invalide|Echec du telechargement").unwrap());
    static REFUS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"HTTP 40[13]").unwrap());
    let code = CODE.captures(msg).map(|c| c[1].to_string()).unwrap_or_default();

    if msg == "BUSY" {
        return g("Une partie est déjà en cours", "Ferme le jeu en cours ou attends la fin de l’installation, puis relance.", None);
    }
    if PAS_DE_REPONSE.is_match(msg) {
        return g("Connexion interrompue", "Vérifie ta connexion, puis relance.", Some("reessayer"));
    }
    if msg == "NEED_MICROSOFT" {
        return g("Compte Minecraft requis", "Ajoute ton compte Microsoft qui possède Minecraft Java.", Some("comptes"));
    }
    if msg == "NEED_HUB" {
        return g("Compte Discord requis", "Connecte ton compte Discord du HUB pour jouer sur ce serveur.", Some("comptes"));
    }
    if EXPIRE.is_match(msg) {
        return g("Session expirée", "Reconnecte ce compte dans les paramètres.", Some("comptes"));
    }
    if INACCESSIBLE.is_match(msg) {
        return g("Accès retiré", "Contacte l’équipe du serveur si c’est une erreur.", None);
    }
    if let Some(reste) = msg.strip_prefix("DISK_FULL:") {
        return g("Disque presque plein", &format!("Il reste {reste}. Libère au moins 3 Go, puis relance."), Some("reessayer"));
    }
    if code == "ENOSPC" {
        return g("Disque plein", "Libère de l’espace, puis relance.", Some("reessayer"));
    }
    if ["EPERM", "EACCES", "EBUSY"].contains(&code.as_str()) {
        return g("Un fichier est bloqué", "Ferme le jeu s’il tourne et vérifie ton antivirus, puis relance.", Some("diagnostic"));
    }
    if ["ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"].contains(&code.as_str()) || RESEAU.is_match(msg) {
        return g("Connexion interrompue", "Vérifie ta connexion, puis lance le diagnostic.", Some("diagnostic"));
    }
    if CORROMPU.is_match(msg) {
        return g("Fichier corrompu", "Clique sur « Réparer » pour le retélécharger.", Some("reparer"));
    }
    if REFUS.is_match(msg) {
        return g("Accès refusé par le HUB", "Reconnecte ton compte Discord.", Some("comptes"));
    }
    g("Le lancement a échoué", if msg.is_empty() { "Erreur inconnue." } else { msg }, Some("diagnostic"))
}
