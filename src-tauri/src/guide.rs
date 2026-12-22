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
    // Les deux formes : nos messages tutoient, ceux du HUB peuvent encore vouvoyer.
    static EXPIRE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)Session .*expir|reconnectez?\b").unwrap());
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

/* ------------------------------------------------------------- plantages */

/// Mod que le texte designe, par ordre de fiabilite : la ligne de Fabric qui
/// nomme le mod fautif, puis le mixin qui a echoue, puis les « mods suspects »
/// du rapport de plantage.
pub fn culprit(t: &str) -> Option<String> {
    static ESSAIS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        [
            // Could not execute entrypoint stage 'main' due to errors, provided by 'monmod'
            r"(?i)provided by '([a-z0-9_.-]+)'",
            // Mixin apply for mod monmod failed / Mixin [x.mixins.json:...] from mod monmod
            r"(?i)Mixin apply for mod ([a-z0-9_.-]+) failed",
            r"(?i)\bfrom mod ([a-z0-9_.-]+)",
            // Suspected Mods: Mon Mod (monmod), ...
            r"(?i)Suspected Mods?:\s*(?:\r?\n\s*)?[^\r\n(]*\(([a-z0-9_.-]+)\)",
        ]
        .iter()
        .map(|r| Regex::new(&r.replace(r"\bfrom", r"(?-u:\b)from")).unwrap())
        .collect()
    });
    static ECARTES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(minecraft|java|fabricloader|fabric-api|mixinextras|none|unknown)$").unwrap());
    for re in ESSAIS.iter() {
        if let Some(m) = re.captures(t) {
            if !ECARTES.is_match(&m[1]) {
                return Some(m[1].to_lowercase());
            }
        }
    }
    None
}

struct Dependance {
    mod_nom: String,
    mod_id: String,
    besoin: String,
    mauvaise_version: bool,
}

/// Dependance manquante, telle que Fabric l'ecrit avant de refuser de demarrer.
fn missing_dependency(t: &str) -> Option<Dependance> {
    // - Mod 'Mon Mod' (monmod) 1.0 requires any version of mod 'Autre' (autre), which is missing!
    // - Mod 'Mon Mod' (monmod) 1.0 requires version 2.0 or later of 'autre', which is missing!
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)Mod '([^']+)' \(([a-z0-9_.-]+)\)[^\n]*?requires[^\n]*?of (?:mod )?'([^']+)'(?: \(([a-z0-9_.-]+)\))?[^\n]*?(missing|but only the wrong version)").unwrap()
    });
    let m = RE.captures(t)?;
    Some(Dependance { mod_nom: m[1].into(), mod_id: m[2].to_lowercase(), besoin: m[3].into(), mauvaise_version: m[5].to_lowercase().contains("wrong") })
}

/// Deux fois le meme mod : le nom du mod, ou rien s'il n'est pas lisible.
fn duplicate(t: &str) -> Option<String> {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:Duplicate|Found duplicate) mods?[^\n]*?(?:'([^']+)'|(?-u:\b)([a-z0-9_.-]+)(?-u:\b)) ?\(?([a-z0-9_.-]+)?").unwrap()
    });
    let m = RE.captures(t)?;
    Some([1, 2, 3].iter().find_map(|i| m.get(*i).map(|x| x.as_str()).filter(|x| !x.is_empty())).unwrap_or("").to_string())
}

/// Fin anormale du jeu : rapport de plantage, ou a defaut les dernieres lignes.
/// Le texte vient du jeu, on n'y cherche que des signatures connues.
///
/// `custom` : mods personnels du joueur (id, nom). Un mod en cause qui en fait
/// partie change tout : le joueur peut regler le probleme lui-meme en le
/// desactivant, sans attendre l'equipe du serveur.
pub fn from_crash(texte: &str, custom: &[(String, String)]) -> Option<Value> {
    let t = texte;
    if t.is_empty() {
        return None;
    }
    let perso: std::collections::HashMap<String, String> = custom.iter().filter(|(id, _)| !id.is_empty()).map(|(id, n)| (id.to_lowercase(), if n.is_empty() { id.clone() } else { n.clone() })).collect();
    let mine = |id: Option<&str>| id.and_then(|i| perso.get(i)).cloned();
    let re = |r: &str| Regex::new(r).unwrap();

    if re(r"(?i)Could not reserve enough space|Error occurred during initialization of VM|Invalid maximum heap size").is_match(t) {
        return Some(g("Mémoire refusée par Java", "Baisse la mémoire allouée dans les paramètres.", Some("memoire")));
    }
    if t.contains("java.lang.OutOfMemoryError") {
        return Some(g("Mémoire insuffisante", "Augmente la mémoire allouée à 6 ou 8 Go.", Some("plus_ram")));
    }
    if t.contains("trying to load net.fabricmc.loader.impl.FabricLoaderImpl from target class loader") {
        return Some(g("Dossier de données redirigé", "Lance le launcher depuis son raccourci.", None));
    }
    if let Some(dep) = missing_dependency(t) {
        let perso_nom = mine(Some(&dep.mod_id));
        let quoi = if dep.mauvaise_version { format!("une autre version de « {} »", dep.besoin) } else { format!("« {} », qui n’est pas installé", dep.besoin) };
        if let Some(p) = perso_nom {
            return Some(g("Il manque un mod à l’un des tiens", &format!("Ton mod « {p} » a besoin de {quoi}. Ajoute-le, ou désactive « {p} » dans la fenêtre Mods."), Some("mods")));
        }
        return Some(g("Il manque un mod au modpack", &format!("Le mod « {} » a besoin de {quoi}. Envoie le rapport à l’équipe du serveur.", dep.mod_nom), None));
    }
    if let Some(nom) = duplicate(t) {
        let retire = if nom.is_empty() { "Retire-le".to_string() } else { format!("Retire « {nom} »") };
        return Some(g("Un mod est installé deux fois", &format!("{retire} de tes mods personnels. Sinon, clique sur « Réparer »."), Some(if perso.is_empty() { "reparer" } else { "mods" })));
    }
    let qui = culprit(t);
    if re(r"(?i)UnsupportedClassVersionError|compiled by a more recent version of the Java Runtime").is_match(t) {
        if let Some(p) = mine(qui.as_deref()) {
            return Some(g("Mod trop récent pour ce jeu", &format!("Désactive ton mod « {p} » dans la fenêtre Mods, puis relance."), Some("mods")));
        }
        return Some(g("Mod incompatible avec Java", "Envoie le rapport à l’équipe du serveur.", None));
    }
    if re(r"(?i)ZipException|zip END header not found|invalid (CEN|LOC) header|Failed to read mod file|error in opening zip file").is_match(t) {
        if !perso.is_empty() && perso.values().any(|n| t.contains(n.as_str())) {
            return Some(g("Un de tes mods est abîmé", "Retire-le puis ajoute-le de nouveau dans la fenêtre Mods.", Some("mods")));
        }
        return Some(g("Fichier du jeu abîmé", "Clique sur « Réparer » pour le retélécharger.", Some("reparer")));
    }
    if re(r"(?i)EXCEPTION_ACCESS_VIOLATION|A fatal error has been detected by the Java Runtime Environment").is_match(t) {
        if re(r"(?i)(nvoglv|atio6axx|atioglxx|ig\d+icd|amdxc|nvwgf)").is_match(t) {
            return Some(g("Plantage du pilote graphique", "Mets à jour ton pilote graphique, sinon réinitialise l’affichage.", Some("video")));
        }
        return Some(g("Plantage de Java", "Mets à jour ton pilote graphique, puis relance.", Some("diagnostic")));
    }
    if re(r"(?i)Failed to (create|initialize) (OpenGL|GLFW|SDL)|No OpenGL context|Pixel format not accelerated|atio6axx|nvoglv|ig\d+icd").is_match(t) {
        return Some(g("Pilote graphique", "Mets à jour ton pilote, ou force la carte dédiée pour Java.", Some("video")));
    }
    if re(r"(?i)AccessDeniedException|Access is denied|Accès refusé").is_match(t) {
        return Some(g("Fichier bloqué", "Vérifie ton antivirus, puis relance.", Some("diagnostic")));
    }
    if re(r"(?i)shaderpack|Iris.*(failed|error)|Failed to (load|compile) shader").is_match(t) && re(r"(?i)\biris\b").is_match(t) {
        return Some(g("Shader en cause", "Réinitialise l’affichage pour couper les shaders.", Some("video")));
    }

    // Le mod fautif, s'il est nomme : le joueur sait au moins ou regarder.
    if let Some(p) = mine(qui.as_deref()) {
        return Some(g("Un de tes mods fait planter le jeu", &format!("Désactive « {p} » dans la fenêtre Mods, puis relance."), Some("mods")));
    }
    let en_cause = |q: &Option<String>| q.as_ref().map(|q| format!(" (en cause : « {q} »)")).unwrap_or_default();
    if re(r"(?i)Incompatible mods? found|Mod resolution failed|Mixin apply .* failed|MixinApplyError").is_match(t) {
        if !perso.is_empty() {
            return Some(g("Mods incompatibles", &format!("Désactive tes mods personnels{}, puis relance.", en_cause(&qui)), Some("mods")));
        }
        return Some(g("Modpack incompatible", &format!("Envoie le rapport à l’équipe du serveur{}.", en_cause(&qui)), None));
    }
    if let Some(q) = &qui {
        if !perso.is_empty() {
            return Some(g("Le jeu a planté", &format!("En cause : « {q} ». Essaie sans tes mods personnels, sinon envoie le rapport à l’équipe."), Some("mods")));
        }
        return Some(g("Le jeu a planté", &format!("En cause : « {q} ». Envoie le rapport à l’équipe du serveur."), None));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plantages() {
        let c = [("monmod".to_string(), "Mon Mod".to_string())];
        let dep = "- Mod 'Mon Mod' (monmod) 1.0 requires any version of mod 'Autre' (autre), which is missing!";
        assert_eq!(from_crash(dep, &c).unwrap()["title"], "Il manque un mod à l’un des tiens");
        assert_eq!(from_crash(dep, &[]).unwrap()["title"], "Il manque un mod au modpack");
        assert_eq!(from_crash("java.lang.OutOfMemoryError: Java heap space", &[]).unwrap()["action"], "plus_ram");
        assert_eq!(from_crash("Could not execute entrypoint stage 'main' due to errors, provided by 'monmod'", &c).unwrap()["title"], "Un de tes mods fait planter le jeu");
        assert_eq!(from_crash("provided by 'fabricloader'", &[]), None);
        assert_eq!(from_crash("", &[]), None);
        assert_eq!(culprit("Mixin apply for mod Sodium failed"), Some("sodium".into()));
    }

    #[test]
    fn erreurs() {
        assert_eq!(from_error("EPERM: operation not permitted")["title"], "Un fichier est bloqué");
        for m in ["Session Microsoft expirée : reconnecte ce compte", "Compte refusé : reconnecte ton compte Discord", "reconnectez ce compte"] {
            assert_eq!(from_error(m)["title"], "Session expirée", "{m}");
        }
        assert_eq!(from_error("Instance inaccessible : ton accès a peut-être été retiré")["title"], "Accès retiré");
        assert_eq!(from_error("DISK_FULL:0.8 Go")["title"], "Disque presque plein");
    }
}
