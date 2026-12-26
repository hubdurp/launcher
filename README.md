# Launcher du Hub du RP

Launcher Minecraft (Fabric) des serveurs du [Hub du RP](https://hubdurp.fr), pour Windows et Linux.

Il installe Minecraft, Fabric et le contenu de chaque serveur (mods, configs, packs), garde le tout à jour et lance le jeu avec ton compte Microsoft.

Téléchargement :

- [Windows 10 et 11, 64 bits](https://hubdurp.fr/dl/launcher/Launcher-HUB-du-RP-setup.exe)
- [Linux 64 bits, AppImage](https://hubdurp.fr/dl/launcher/Launcher-HUB-du-RP.AppImage)

## Ce que fait le launcher

- Installe Minecraft et Fabric depuis les serveurs officiels de Mojang et de Fabric, avec contrôle de l'empreinte de chaque fichier.
- Installe le contenu de chaque serveur depuis le Hub du RP, avec contrôle SHA-256 de chaque fichier.
- Connecte ton compte Microsoft pour jouer. Les jetons sont chiffrés sur le disque. Sous Windows, le système s'en charge. Sous Linux, la clé est dans le trousseau de la session, ou dans un fichier lisible par toi seul si tu n'as pas de trousseau.
- Gère les mods optionnels, tes mods perso (si le serveur les autorise), tes packs de textures et tes shaders.
- Propose les mises à jour du launcher. Chaque fichier porte une signature Ed25519, vérifiée avant l'installation.

## Ce que le launcher envoie, et à qui

| Destination | Quand | Quoi |
|---|---|---|
| Mojang, Microsoft, Xbox Live | Connexion et lancement | La connexion Microsoft standard du jeu |
| piston-meta.mojang.com, launchermeta.mojang.com, libraries.minecraft.net, resources.download.minecraft.net | Installation | Rien, téléchargement seul |
| meta.fabricmc.net, maven.fabricmc.net | Installation | Rien, téléchargement seul |
| hubdurp.fr | Connexion par Discord | Le code de connexion à usage unique |
| hubdurp.fr | Ouverture et toutes les 3 minutes | La liste des serveurs auxquels tu as accès, les actualités |
| hubdurp.fr | Recherche d'une mise à jour du launcher | Rien, téléchargement seul |
| hubdurp.fr | Installation d'un serveur | Les fichiers du serveur, avec ton jeton d'accès |
| hubdurp.fr | Pendant une partie | Début, signe de vie toutes les 5 minutes et fin de partie, avec la version du launcher. Sur les serveurs protégés par l'anti-triche, ton UUID Minecraft et les modifications du jeu détectées pendant la partie |
| hubdurp.fr | Page Amis ouverte ou non | Ta présence, tes messages et tes demandes d'amis |
| hubdurp.fr | Quand tu cliques sur « Partager » | Le journal choisi, jetons masqués |
| api.modrinth.com | Recherche de mises à jour de tes mods perso | L'empreinte SHA-1 de ces mods |
| crafthead.net | Affichage de ta tête de joueur | Ton UUID Minecraft, dans l'adresse de l'image |
| cdn.discordapp.com | Affichage des avatars | Rien, téléchargement seul |
| Discord (sur ton PC) | Launcher ouvert | Ton statut « Joue à… », désactivable dans les paramètres |

Rien d'autre : pas de publicité, pas de traceur tiers.

## Construire depuis les sources

Le launcher est écrit en Rust avec [Tauri 2](https://v2.tauri.app/fr/). Son interface est en HTML, CSS et JavaScript, sans étape de construction.

Il faut Rust 1.85 ou plus récent, les [prérequis de Tauri](https://v2.tauri.app/fr/start/prerequisites/) et sa ligne de commande :

```
cargo install tauri-cli --version "^2" --locked
```

Les commandes suivantes se lancent depuis `src-tauri`.

| Commande | Effet |
|---|---|
| `cargo tauri dev` | Ouvre le launcher en développement |
| `cargo test` | Lance les tests |
| `cargo tauri build --bundles nsis` | Construit l'installateur Windows dans `target/release/bundle/nsis` |

Un launcher de développement lit les comptes et les fichiers du launcher installé. Pour l'isoler, donne-lui d'autres emplacements avec ces variables d'environnement :

- `LAUNCHER_DATA_DIR` : dossier des fichiers de jeu ;
- `LAUNCHER_STORE` : fichier des réglages et des comptes, par exemple `C:\essai\config.json`.

### AppImage pour Linux

L'AppImage se construit dans une image Docker sous Ubuntu 22.04, pour s'ouvrir aussi sur les distributions plus anciennes. Depuis la racine du dépôt :

```
bash tools/linux/dans-image.sh 'cargo tauri build --bundles appimage'
```

Le fichier arrive dans `src-tauri/target-linux/release/bundle/appimage`. Pour lancer les tests sous Linux, remplace la commande entre apostrophes par `cargo test`.

L'AppImage embarque la bibliothèque FreeType de l'image de construction. Avec celle des distributions récentes, le moteur de la page plante au premier emoji en couleurs (police Noto COLRv1).

### Application pour macOS

Il faut un Mac avec les outils en ligne de commande d'Xcode, Rust et Node.js :

```
rustup target add aarch64-apple-darwin x86_64-apple-darwin
cd src-tauri && npx @tauri-apps/cli@2 build --target universal-apple-darwin --bundles app,dmg
```

L'application et l'image disque arrivent dans `src-tauri/target/universal-apple-darwin/release/bundle`. L'action GitHub `macOS` fait la même construction.

### Modifier l'interface

`node tools/apercu/serveur.mjs` ouvre l'interface dans un navigateur, avec des données inventées. Rien n'est à compiler. L'adresse est `http://127.0.0.1:4196/?s=nominal`. Il faut Node.js 22 ou plus récent.

Un launcher construit depuis les sources se connecte au Hub du RP comme la version officielle. Les serveurs restent réservés aux joueurs qui y ont accès.

## Vérifier un téléchargement

L'installateur Windows n'a pas encore de certificat de signature. Windows affiche donc un avertissement à la première installation.

Chaque version est publiée avec un fichier `.sig` à côté du téléchargement. Il contient une signature Ed25519 du texte `hubrp-maj:<version>:<empreinte SHA-512 en base64>`. La clé publique est dans `src-tauri/src/maj.rs` (`CLE_MAJ`). Le launcher fait cette vérification avant chaque mise à jour automatique.

## Arborescence

- `src-tauri/src` : le programme en Rust (installation, téléchargements, comptes, lancement du jeu, mises à jour).
- `src/renderer` : l'interface.
- `src/nouveautes.json` : les nouveautés affichées après une mise à jour.
- `config/pack.json` : configuration du launcher (adresses du Hub, comptes Microsoft).
- `mods/hub-title` : mini-mod Fabric qui met le nom du serveur dans le titre de la fenêtre du jeu (`tools/build-title-mod.mjs`).
- `build` : icônes, textes et étapes de l'installateur Windows.
- `tools` : construction, publication, signature et aperçu de l'interface.
- `src/main` et `src/core` : l'ancienne version Electron, jusqu'à la 0.2.1. Elle n'est plus publiée et sert de référence au code Rust. Les scripts `start`, `dev` et `dist` de `package.json` la concernent.

## Licence

Le code est sous licence [GPL-3.0](LICENSE). Le nom « Hub du RP », ses logos et les visuels des serveurs ne sont pas couverts par cette licence : voir [TRADEMARKS.md](TRADEMARKS.md).

Pour signaler une faille de sécurité : [SECURITY.md](SECURITY.md).
