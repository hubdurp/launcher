//! Portage de `src/core/redact.js` : masquage des secrets dans tout texte qui
//! sort du launcher (journal, rapport de plantage, diagnostic copie pour le
//! support). Un joueur colle volontiers son rapport sur Discord : un jeton qui
//! y figure donne acces a son compte, on les retire tous avant ecriture.
//!
//! Les classes `\w` et `\b` de JavaScript sont ASCII : elles sont ecrites en
//! clair ici, sinon Rust les etendrait a tout Unicode et le masquage differerait.

use regex::Regex;
use std::sync::LazyLock;

static MOTIFS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        // Arguments de lancement du jeu.
        (r"(--accessToken\s+)\S+", "${1}[masqué]"),
        (r"(--xuid\s+)\S+", "${1}[masqué]"),
        // Anciennes versions de Minecraft : « Session ID is token:... ».
        (r"(Session ID is token:)[^)\s]+", "${1}[masqué]"),
        // Champs JSON ou cle=valeur : access_token, refreshToken, id_token...
        (r#"(?i)("?(?:access|refresh|id|client)_?token"?\s*[:=]\s*"?)[^"\s,}&]+"#, "${1}[masqué]"),
        (r"(?i)(Authorization:\s*(?:Bearer\s+)?|Bearer\s+)[A-Za-z0-9_.~+/-]+=*", "${1}[masqué]"),
        // JWT (jetons du hub, de Minecraft) : trois blocs base64url.
        (r"(?-u:\b)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}", "[jeton masqué]"),
        // Jeton de rafraichissement Microsoft (M.C5xx_BAY.0.U.-...).
        (r"(?-u:\b)M\.C[0-9]{3}_[A-Za-z0-9_.!*$-]{16,}", "[jeton masqué]"),
        // Parametres d'URL sensibles.
        (r"(?i)([?&](?:code|token|hubToken|state)=)[^&\s]+", "${1}[masqué]"),
    ]
    .into_iter()
    .map(|(re, par)| (Regex::new(re).expect("motif de masquage"), par))
    .collect()
});

pub fn redact(texte: &str) -> String {
    let mut out = texte.to_string();
    for (re, par) in MOTIFS.iter() {
        out = re.replace_all(&out, *par).into_owned();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masque_les_jetons() {
        assert_eq!(redact("--accessToken abc123 --xuid 99 --x"), "--accessToken [masqué] --xuid [masqué] --x");
        assert_eq!(redact(r#"{"access_token":"zzz","refreshToken": "yyy"}"#), r#"{"access_token":"[masqué]","refreshToken": "[masqué]"}"#);
        // Correctif par rapport a redact.js, ou « Bearer » etait pris pour la valeur et le jeton restait.
        assert_eq!(redact("Authorization: Bearer abc.def-ghi=="), "Authorization: Bearer [masqué]");
        assert_eq!(redact("Authorization: abc"), "Authorization: [masqué]");
        assert_eq!(redact("Bearer abc.def-ghi=="), "Bearer [masqué]");
        assert_eq!(redact("x eyJabcdefgh.ijklmnopq.rstuvwxyz y"), "x [jeton masqué] y");
        assert_eq!(redact("M.C507_BAY.0.U.-Crp1234567890abcdef"), "[jeton masqué]");
        assert_eq!(redact("https://h/cb?code=XYZ&state=ABC&ok=1"), "https://h/cb?code=[masqué]&state=[masqué]&ok=1");
        assert_eq!(redact("Session ID is token:abc)"), "Session ID is token:[masqué])");
        // `\b` ASCII : un caractere accentue colle au jeton n'ouvre pas de frontiere de mot.
        assert_eq!(redact("éeyJabcdefgh.ijklmnopq.rstuvwxyz"), "é[jeton masqué]");
        assert_eq!(redact("rien a masquer"), "rien a masquer");
    }
}
