//! Portage de `src/core/ping.js` : Server List Ping, ce que le client fait
//! quand il affiche une ligne dans la liste des serveurs. Deux paquets a
//! envoyer, un JSON en retour (joueurs, description, version).

use serde_json::{json, Value};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn var_int(valeur: i64) -> Vec<u8> {
    // `value >>> 0` : -1 devient 0xFFFFFFFF, soit cinq octets.
    let mut v = valeur as i32 as u32;
    let mut out = vec![];
    loop {
        let mut o = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            o |= 0x80;
        }
        out.push(o);
        if v == 0 {
            return out;
        }
    }
}

/// `Err` : donnees incompletes (on attend la suite) ; une valeur trop longue compte pareil.
fn lire_var_int(b: &[u8], depart: usize) -> Result<(i64, usize), ()> {
    let (mut valeur, mut taille) = (0i32, 0usize);
    loop {
        let o = *b.get(depart + taille).ok_or(())?;
        valeur |= ((o & 0x7f) as i32).wrapping_shl(7 * taille as u32);
        taille += 1;
        if taille > 5 {
            return Err(());
        }
        if o & 0x80 == 0 {
            return Ok((valeur as i64, taille));
        }
    }
}

fn motd_plat(d: &Value) -> String {
    match d {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        _ => {
            let mut t = d["text"].as_str().unwrap_or("").to_string();
            for e in d["extra"].as_array().into_iter().flatten() {
                t.push_str(&motd_plat(e));
            }
            t
        }
    }
}

/// Le nettoyage se fait une fois, sur le texte complet, quelle qu'en soit la forme.
fn motd(d: &Value) -> Value {
    let sans_codes = regex::Regex::new("§.").unwrap().replace_all(&motd_plat(d), "").into_owned();
    let t = regex::Regex::new(r"[ \t]+").unwrap().replace_all(&sans_codes, " ").trim().to_string();
    if t.is_empty() { Value::Null } else { Value::String(t) }
}

pub async fn ping(host: &str, port: u16) -> Option<Value> {
    let delai = Duration::from_millis(4000);
    // Le delai de Node est un delai d'inactivite : il vaut pour chaque etape.
    let mut s = tokio::time::timeout(delai, tokio::net::TcpStream::connect((host, port))).await.ok()?.ok()?;
    let mut hs = vec![];
    hs.extend(var_int(0));
    hs.extend(var_int(-1)); // version du protocole : -1 signifie « je demande juste le statut »
    hs.extend(var_int(host.len() as i64));
    hs.extend(host.as_bytes());
    hs.extend(port.to_be_bytes());
    hs.extend(var_int(1)); // etat suivant : status
    let mut paquet = var_int(hs.len() as i64);
    paquet.extend(hs);
    paquet.extend([0x01, 0x00]); // status request
    s.write_all(&paquet).await.ok()?;
    let mut buf: Vec<u8> = vec![];
    let mut morceau = [0u8; 4096];
    loop {
        let n = tokio::time::timeout(delai, s.read(&mut morceau)).await.ok()?.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&morceau[..n]);
        let Ok((longueur, taille)) = lire_var_int(&buf, 0) else { continue };
        if (buf.len() as i64) < taille as i64 + longueur {
            continue; // paquet incomplet
        }
        let mut d = taille;
        let Ok((_, id)) = lire_var_int(&buf, d) else { continue };
        d += id;
        let Ok((jl, js)) = lire_var_int(&buf, d) else { continue };
        d += js;
        let fin = d + jl.max(0) as usize;
        let Some(brut) = buf.get(d..fin) else { continue };
        let Ok(json) = serde_json::from_slice::<Value>(brut) else { continue };
        let entier = |v: &Value| v.as_i64().map(Value::from).unwrap_or(Value::from(0));
        return Some(json!({
            "online": entier(&json["players"]["online"]),
            "max": entier(&json["players"]["max"]),
            "version": json["version"]["name"].clone(),
            "motd": motd(&json["description"]),
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn varint() {
        assert_eq!(var_int(0), vec![0]);
        assert_eq!(var_int(300), vec![0xac, 0x02]);
        assert_eq!(var_int(-1), vec![0xff, 0xff, 0xff, 0xff, 0x0f]);
        assert_eq!(lire_var_int(&[0xac, 0x02], 0), Ok((300, 2)));
        assert!(lire_var_int(&[0xac], 0).is_err());
    }

    #[test]
    fn description() {
        assert_eq!(motd(&json!({"text": "§aBonjour  ", "extra": [{"text": " le\tmonde§r"}]})), json!("Bonjour le monde"));
        assert_eq!(motd(&json!("")), Value::Null);
    }

    /// Serveur factice : repond au statut comme le ferait Minecraft.
    #[tokio::test]
    async fn dialogue() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut b = [0u8; 256];
            let _ = s.read(&mut b).await;
            let j = br#"{"version":{"name":"26.3"},"players":{"online":3,"max":20},"description":{"text":"Salut"}}"#;
            let mut corps = var_int(0);
            corps.extend(var_int(j.len() as i64));
            corps.extend(j);
            let mut p = var_int(corps.len() as i64);
            p.extend(corps);
            // Deux paquets TCP : le client doit recoller.
            s.write_all(&p[..5]).await.unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
            s.write_all(&p[5..]).await.unwrap();
        });
        let r = ping("127.0.0.1", port).await.unwrap();
        assert_eq!(r, json!({"online": 3, "max": 20, "version": "26.3", "motd": "Salut"}));
    }
}
