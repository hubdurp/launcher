//! Portage de `src/core/paths.js` : ou vivent les fichiers du jeu.
//!
//! Tout ce qui se partage entre versions (bibliotheques, ressources, Java) vit a
//! la racine ; seul le dossier de jeu est propre a chaque serveur. Les memes
//! chemins qu'Electron : les deux versions voient les memes installations.

use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct Chemins {
    pub root: PathBuf,
    /// Dossier de jeu passe a Minecraft.
    pub instance: PathBuf,
    pub libraries: PathBuf,
    pub assets: PathBuf,
    pub asset_objects: PathBuf,
    pub asset_indexes: PathBuf,
    pub versions: PathBuf,
    pub java: PathBuf,
    pub natives: PathBuf,
    pub mods: PathBuf,
    pub manifest: PathBuf,
    pub archive: PathBuf,
    pub logs: PathBuf,
}

/// Racine des donnees de jeu (`rootDir`), relue a chaque appel : le joueur peut la deplacer.
pub fn root_dir() -> PathBuf {
    crate::magasin::racine(&crate::magasin::Store::lire()).0
}

pub fn layout(pack_id: &str) -> Chemins {
    let root = root_dir();
    let instance = root.join("instances").join(pack_id);
    Chemins {
        instance: instance.clone(),
        libraries: root.join("libraries"),
        assets: root.join("assets"),
        asset_objects: root.join("assets").join("objects"),
        asset_indexes: root.join("assets").join("indexes"),
        versions: root.join("versions"),
        java: root.join("java"),
        natives: instance.join("natives"),
        mods: instance.join("mods"),
        manifest: root.join(format!("manifest_{pack_id}.json")),
        archive: root.join(format!("latest_{pack_id}.zip")),
        logs: root.join("logs"),
        root,
    }
}
