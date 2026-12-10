"""Genere l'icone et les visuels de l'installateur dans build/.

    python tools/installer-art.py

Les visuels sont dessines en HTML (police et fond du HUB, deja embarques dans
l'interface) puis photographies par Chrome sans fenetre : les modifier revient
a modifier du CSS, pas a retoucher des BMP a la main. Pillow convertit ensuite
dans les formats qu'attend NSIS : BMP 24 bits pour les bandeaux, ICO
multi-tailles pour l'icone.

Tailles exactes de NSIS a 100 % d'echelle : barre laterale 164 x 314, bandeau
d'en-tete 150 x 57. A d'autres tailles, NSIS les etire et le texte bave.
"""

import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
RENDERER = ROOT / "src" / "renderer"
BUILD = ROOT / "build"
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"

INK = "#263635"
INK_DEEP = "#1a2625"
HUB = "#96e9e6"
HUB_MID = "#80d8d5"

FONT = (RENDERER / "fonts" / "BebasNeue-Regular.ttf").as_uri()
BACKDROP = (RENDERER / "img" / "hub-fond.webp").as_uri()
BRAND = ROOT / "assets" / "brand"
# Icone de l'application : le logo complet en monochrome, encre sur un theme
# clair, blanc sur un theme sombre. Windows ne sait pas changer seul l'icone d'un
# programme selon le theme : l'installateur choisit celle des raccourcis, et le
# launcher celle de sa fenetre (voir build/installer.nsh et main.js).
MONO = {
    "light": (BRAND / "hubrp-mono-ink.svg").as_uri(),
    "dark": (BRAND / "hubrp-mono-blanc.svg").as_uri(),
}
# Visuels de l'installateur : l'icone cyan arrondie du jeu livre.
LOGO = (BRAND / "app-icon-mono-arrondie.svg").as_uri()

BASE_CSS = f"""
@font-face {{ font-family: Bebas; src: url("{FONT}"); }}
* {{ box-sizing: border-box; margin: 0; }}
html, body {{ background: transparent; overflow: hidden; }}
body {{ font-family: "Segoe UI", sans-serif; }}
.display {{ font-family: Bebas, sans-serif; letter-spacing: .01em; line-height: .9; }}
"""

def icon_page(uri: str) -> str:
    return f'<img src="{uri}" style="position:absolute; inset:0; width:100%; height:100%;">'

SIDEBAR = f"""
<div style="position:absolute; inset:0; background:url('{BACKDROP}') 38% center / cover;"></div>
<div style="position:absolute; inset:0; background:linear-gradient(180deg,
     rgba(26,38,37,.35) 0%, rgba(26,38,37,.55) 45%, {INK_DEEP} 88%);"></div>
<img src="{LOGO}" style="position:absolute; left:16px; top:18px; width:58px; height:58px;
     filter:drop-shadow(3px 3px 0 {INK});">
<div style="position:absolute; left:16px; right:10px; bottom:26px;">
  <span style="display:inline-block; padding:2px 7px; border-radius:99px; background:{HUB};
               color:{INK}; font-size:8.5px; font-weight:700; letter-spacing:.08em;">LE LAUNCHER DU</span>
  <div class="display" style="margin-top:8px; font-size:50px; color:#fff;
       text-shadow:3px 3px 0 {HUB_MID};">HUB</div>
  <div class="display" style="font-size:50px; color:{HUB}; text-shadow:3px 3px 0 {INK};">DU RP</div>
  <div style="margin-top:10px; font-size:9.5px; color:rgba(255,255,255,.6);">hubdurp.fr</div>
</div>
"""

# Bandeau d'en-tete : NSIS le cale a droite, sur le fond anthracite fixe par
# MUI_BGCOLOR dans installer.nsh.
HEADER = f"""
<div style="position:absolute; inset:0; background:{INK}; display:flex; align-items:center;
            justify-content:flex-end; gap:8px; padding-right:10px;">
  <span class="display" style="font-size:22px; color:{HUB}; padding-top:3px;">LAUNCHER</span>
  <img src="{LOGO}" style="width:40px; height:40px;">
</div>
"""


def shoot(body: str, width: int, height: int, out: Path) -> Image.Image:
    html = f"<!doctype html><meta charset='utf-8'><style>{BASE_CSS}</style><body>{body}</body>"
    with tempfile.TemporaryDirectory() as tmp:
        page = Path(tmp) / "page.html"
        page.write_text(html, encoding="utf-8")
        subprocess.run(
            [
                CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars",
                "--force-device-scale-factor=1", "--default-background-color=00000000",
                "--allow-file-access-from-files", "--virtual-time-budget=2000",
                f"--window-size={width},{height}", f"--screenshot={out}", page.as_uri(),
            ],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    img = Image.open(out)
    img.load()
    if img.size != (width, height):
        img = img.crop((0, 0, width, height))
    return img


def main() -> None:
    BUILD.mkdir(exist_ok=True)

    # Une image par taille, dessinee a sa vraie taille, pour chaque theme.
    sizes = [16, 24, 32, 48, 64, 128, 256]
    (BUILD / "icons").mkdir(exist_ok=True)
    for theme, uri in MONO.items():
        frames = []
        for px in sizes:
            tmp = BUILD / f"_icon{px}.png"
            frames.append(shoot(icon_page(uri), px, px, tmp).convert("RGBA"))
            os.remove(tmp)
        frames[-1].save(BUILD / "icons" / f"hubrp-{theme}.ico", sizes=[(p, p) for p in sizes], append_images=frames[:-1])
        frames[-1].save(BUILD / "icons" / f"hubrp-{theme}.png")
    # Icone de l'executable : celle du theme clair, celui de Windows par defaut.
    shutil.copyfile(BUILD / "icons" / "hubrp-light.ico", BUILD / "icon.ico")
    shutil.copyfile(BUILD / "icons" / "hubrp-light.png", BUILD / "icon.png")

    for name, body, size in (
        ("installerSidebar", SIDEBAR, (164, 314)),
        ("installerHeader", HEADER, (150, 57)),
    ):
        png = BUILD / f"{name}.png"
        img = shoot(body, *size, png).convert("RGB")
        img.save(BUILD / f"{name}.bmp")
        os.remove(png)

    print("build/ : icon.ico, icons/hubrp-light|dark.ico, installerSidebar.bmp, installerHeader.bmp")


if __name__ == "__main__":
    main()
