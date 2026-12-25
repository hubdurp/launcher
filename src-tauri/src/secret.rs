//! Lecture des jetons chiffres par `safeStorage` d'Electron, sans les modifier.
//!
//! Sous Windows, safeStorage est le chiffrement de Chromium : une cle AES-256
//! tiree au hasard, protegee par DPAPI dans `<userData>\Local State`
//! (`os_crypt.encrypted_key`, prefixe « DPAPI »), puis chaque valeur en
//! AES-256-GCM sous la forme `v10` + nonce de 12 octets + chiffre + etiquette.
//!
//! Le plan de migration prevoyait que tout le monde se reconnecte. Relire cette
//! cle evite peut-etre cette reconnexion ; en phase 0, elle sert seulement a
//! savoir si le joueur est connecte (comme `loggedIn()`), aucun jeton ne part
//! sur le reseau.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;

/// Jetons d'un poste ou DPAPI ne repond pas, le temps de cette session (`jetonsVolatils`).
static VOLATILS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, String>>> = std::sync::LazyLock::new(Default::default);

/// Cle AES de safeStorage, ou rien si elle est absente ou indechiffrable.
pub fn cle() -> Option<[u8; 32]> {
    let brut = std::fs::read(crate::magasin::user_data().join("Local State")).ok()?;
    let etat: Value = serde_json::from_slice(&brut).ok()?;
    let b64 = etat.get("os_crypt")?.get("encrypted_key")?.as_str()?;
    let blob = STANDARD.decode(b64).ok()?;
    let protege = blob.strip_prefix(b"DPAPI")?;
    let clair = protection::dechiffrer(protege)?;
    clair.try_into().ok()
}

/// `decrypt(stored)` d'Electron : `{ enc }` dechiffre, tout le reste vaut null.
/// Les jetons « volatils » ne vivaient qu'en memoire du processus Electron.
pub fn dechiffrer(cle: Option<&[u8; 32]>, stocke: Option<&Value>) -> Option<String> {
    use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
    let stocke = stocke?.as_object()?;
    if let Some(v) = stocke.get("volatil") {
        return VOLATILS.lock().unwrap_or_else(|e| e.into_inner()).get(v.as_str()?).cloned();
    }
    // Ecrit par ce launcher : protection du systeme, sans la cle de Chromium.
    if let Some(d) = stocke.get(protection::CHAMP) {
        let blob = STANDARD.decode(d.as_str()?).ok()?;
        return String::from_utf8(protection::dechiffrer(&blob)?).ok();
    }
    if stocke.contains_key("plain") {
        return None;
    }
    let enc = STANDARD.decode(stocke.get("enc")?.as_str()?).ok()?;
    let reste = enc.strip_prefix(b"v10")?;
    if reste.len() < 12 + 16 {
        return None;
    }
    let (nonce, chiffre) = reste.split_at(12);
    let aes = Aes256Gcm::new_from_slice(cle?).ok()?;
    let clair = aes.decrypt(Nonce::from_slice(nonce), chiffre).ok()?;
    String::from_utf8(clair).ok()
}

/// Chiffre un jeton pour le store de ce launcher : DPAPI sous Windows, lie au
/// compte du joueur ; cle du trousseau sous Linux (voir `linux.rs`). Rien n'est
/// ecrit en clair : sans protection, le jeton reste en memoire (`volatil`).
pub fn chiffrer(valeur: &str) -> Option<Value> {
    if valeur.is_empty() {
        return None;
    }
    if let Some(blob) = protection::chiffrer(valeur.as_bytes()) {
        return Some(serde_json::json!({ protection::CHAMP: STANDARD.encode(blob) }));
    }
    let id: String = (0..16).map(|_| format!("{:02x}", rand::random::<u8>())).collect();
    VOLATILS.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), valeur.to_string());
    Some(serde_json::json!({ "volatil": id }))
}

#[cfg(windows)]
mod protection {
    pub const CHAMP: &str = "dpapi";
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB};

    pub fn chiffrer(donnees: &[u8]) -> Option<Vec<u8>> {
        let entree = CRYPT_INTEGER_BLOB { cbData: u32::try_from(donnees.len()).ok()?, pbData: donnees.as_ptr().cast_mut() };
        let mut sortie = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        // SAFETY : memes garanties que `dechiffrer` ci-dessous.
        unsafe {
            let ok = CryptProtectData(&entree, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut sortie);
            if ok == 0 || sortie.pbData.is_null() {
                return None;
            }
            let v = std::slice::from_raw_parts(sortie.pbData, sortie.cbData as usize).to_vec();
            LocalFree(sortie.pbData.cast());
            Some(v)
        }
    }

    pub fn dechiffrer(donnees: &[u8]) -> Option<Vec<u8>> {
        let entree = CRYPT_INTEGER_BLOB { cbData: u32::try_from(donnees.len()).ok()?, pbData: donnees.as_ptr().cast_mut() };
        let mut sortie = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        // SAFETY : tampons valides pendant l'appel ; la sortie, allouee par
        // Windows, est copiee puis rendue par LocalFree.
        unsafe {
            let ok = CryptUnprotectData(&entree, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut sortie);
            if ok == 0 || sortie.pbData.is_null() {
                return None;
            }
            let v = std::slice::from_raw_parts(sortie.pbData, sortie.cbData as usize).to_vec();
            LocalFree(sortie.pbData.cast());
            Some(v)
        }
    }
}

/// AES-256-GCM : nonce de 12 octets, puis le chiffre et son etiquette.
#[cfg(target_os = "linux")]
mod protection {
    use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
    pub const CHAMP: &str = "cle";

    pub fn chiffrer(donnees: &[u8]) -> Option<Vec<u8>> {
        let nonce: [u8; 12] = rand::random();
        let chiffre = Aes256Gcm::new_from_slice(crate::linux::cle_jetons()?).ok()?.encrypt(Nonce::from_slice(&nonce), donnees).ok()?;
        Some([nonce.as_slice(), &chiffre].concat())
    }

    pub fn dechiffrer(donnees: &[u8]) -> Option<Vec<u8>> {
        let (nonce, chiffre) = donnees.split_at_checked(12)?;
        Aes256Gcm::new_from_slice(crate::linux::cle_jetons()?).ok()?.decrypt(Nonce::from_slice(nonce), chiffre).ok()
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
mod protection {
    pub const CHAMP: &str = "dpapi";
    pub fn chiffrer(_: &[u8]) -> Option<Vec<u8>> {
        None
    }

    pub fn dechiffrer(_: &[u8]) -> Option<Vec<u8>> {
        None
    }
}

#[cfg(all(test, windows))]
mod tests {
    #[test]
    fn dpapi_aller_retour() {
        let c = super::chiffrer("jeton-secret").unwrap();
        assert!(!c.to_string().contains("jeton-secret"));
        assert_eq!(super::dechiffrer(None, Some(&c)).as_deref(), Some("jeton-secret"));
        assert_eq!(super::chiffrer(""), None);
    }
}
