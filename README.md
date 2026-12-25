# Launcher du Hub du RP

Launcher Minecraft (Fabric) des serveurs du [Hub du RP](https://hubdurp.fr), pour Windows et Linux.

Il installe Minecraft, Fabric et le contenu de chaque serveur (mods, configs, packs), garde le tout à jour et lance le jeu avec ton compte Microsoft.

Téléchargement : [hubdurp.fr/dl/launcher](https://hubdurp.fr/dl/launcher/Launcher-HUB-du-RP-setup.exe)

## Ce que fait le launcher

- Installe Minecraft et Fabric depuis les serveurs officiels de Mojang et de Fabric, avec contrôle de l'empreinte de chaque fichier.
- Installe le contenu de chaque serveur depuis le Hub du RP, avec contrôle SHA-256 de chaque fichier.
- Connecte ton compte Microsoft pour jouer. Les jetons sont chiffrés (par Windows, ou avec une clé gardée par le trousseau de la session sous Linux) et ne sont jamais écrits en clair.
- Gère les mods optionnels, tes mods perso (si le serveur les autorise), tes packs de textures et tes shaders.
- Propose les mises à jour du launcher. Chaque installateur porte une signature Ed25519 vérifiée avant installation.

## Ce que le launcher envoie, et à qui

| Destination | Quand | Quoi |
|---|---|---|
| Mojang, Microsoft, Xbox Live | Connexion et lancement | La connexion Microsoft standard du jeu |
| piston-meta.mojang.com, resources.download.minecraft.net | Installation | Rien, téléchargement seul |
| meta.fabricmc.net, maven.fabricmc.net | Installation | Rien, téléchargement seul |
| hubdurp.fr | Connexion par Discord | Le code de connexion à usage unique |
| hubdurp.fr | Ouverture et toutes les 3 minutes | La liste des serveurs auxquels tu as accès, les actualités |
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

Il faut Node.js 22 ou plus récent et Windows.

```
npm install
npm run dev
```

`npm run dev` lance le launcher en développement, avec les données de jeu dans `~/launcher-dev-data`.

```
npm run dist
```

`npm run dist` construit l'installateur dans `dist/`. Sans certificat, il n'est pas signé.

Un launcher construit depuis les sources se connecte au Hub du RP comme la version officielle. Les serveurs restent réservés aux joueurs qui y ont accès.

La version Linux est une AppImage, construite dans une image Docker : `bash tools/linux/dans-image.sh 'cargo tauri build --bundles appimage'`.

## Vérifier un installateur

L'installateur officiel est signé au nom du mainteneur (« Open Source Developer »). Dans Windows : clic droit sur le fichier, Propriétés, onglet Signatures numériques.

Chaque mise à jour automatique est aussi vérifiée par le launcher lui-même avec une clé Ed25519 dont la partie publique est dans `src/main/main.js` (`CLE_MAJ`).

## Arborescence

- `src/main` : processus principal Electron (fenêtres, IPC, mises à jour).
- `src/core` : installation, téléchargements, comptes, lancement du jeu.
- `src/renderer` : interface.
- `mods/hub-title` : mini-mod Fabric qui met le nom du serveur dans le titre de la fenêtre du jeu (`tools/build-title-mod.mjs`).
- `config/pack.json` : configuration du launcher (adresses du Hub, comptes Microsoft).
- `tools` : construction, publication, signature.

## Licence

Le code est sous licence [GPL-3.0](LICENSE). Le nom « Hub du RP », ses logos et les visuels des serveurs ne sont pas couverts par cette licence : voir [TRADEMARKS.md](TRADEMARKS.md).

Pour signaler une faille de sécurité : [SECURITY.md](SECURITY.md).
