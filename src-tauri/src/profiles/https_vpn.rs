//! VPN внутри обычного HTTPS — только клиент, по готовому доступу:
//!
//! - **AnyTLS** (`anytls://`) — TLS с набивкой первых пакетов: не видно, что
//!   внутри ещё один TLS. С Reality движок его не сочетает, поэтому на свои
//!   серверы wpx его не ставит;
//! - **TrustTunnel** (`tt://`, AdGuard) — HTTP/2 или HTTP/3 к серверу со своим
//!   доменом, все соединения в одном потоке;
//! - **MASQUE** — HTTP/3 или HTTP/2 к Cloudflare WARP: файл `config.json`
//!   программы usque. Регистрацию устройства делает она, wpx — нет.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::proto::{dec, label_of, q, truthy, Endpoint, Kind};

// ─── AnyTLS ──────────────────────────────────────────────────────

/// `anytls://пароль@адрес[:порт]/?sni=…&insecure=1#имя` (anytls-go, uri_scheme.md).
pub fn parse_anytls(s: &str) -> Result<Endpoint, String> {
    let u = url::Url::parse(s).map_err(|e| format!("ссылка anytls: {e}"))?;
    let host = u.host_str().ok_or("в ссылке нет адреса сервера")?;
    let pass = dec(u.password().unwrap_or_else(|| u.username()));
    if pass.is_empty() {
        return Err("в ссылке anytls нет пароля".into());
    }
    let mut ep = Endpoint::new(Kind::Anytls, host, u.port().unwrap_or(443));
    ep.secrets.insert("password".into(), json!(pass));
    if let Some(sni) = q(&u, "sni") {
        ep.params.insert("sni".into(), json!(sni));
    }
    if truthy(q(&u, "insecure")) || truthy(q(&u, "allowInsecure")) {
        ep.params.insert("skip-cert-verify".into(), json!(true));
    }
    if let Some(pin) = q(&u, "hpkp") {
        ep.params.insert("fingerprint".into(), json!(pin));
    }
    ep.params.insert("client-fingerprint".into(), json!(q(&u, "fp").unwrap_or_else(|| "chrome".into())));
    ep.label = label_of(&u, &ep);
    Ok(ep)
}

// ─── TrustTunnel ─────────────────────────────────────────────────

/// Число переменной длины (RFC 9000 §16): старшие два бита — длина.
fn varint(b: &mut &[u8]) -> Option<u64> {
    let first = *b.first()?;
    let len = 1usize << (first >> 6);
    let (head, rest) = (b.get(..len)?, b.get(len..)?);
    let v = head[1..].iter().fold(u64::from(first & 0x3f), |v, x| v << 8 | u64::from(*x));
    *b = rest;
    Some(v)
}

/// Поля ссылки: метка — значение (DEEP_LINK.md, TLV).
fn tlv(mut b: &[u8]) -> Option<Vec<(u64, &[u8])>> {
    let mut out = vec![];
    while !b.is_empty() {
        let tag = varint(&mut b)?;
        let len = usize::try_from(varint(&mut b)?).ok()?;
        out.push((tag, b.get(..len)?));
        b = &b[len..];
    }
    Some(out)
}

/// Первый сертификат из склеенных DER: SEQUENCE и её длина.
fn first_der(b: &[u8]) -> Option<&[u8]> {
    if *b.first()? != 0x30 {
        return None;
    }
    let l = *b.get(1)? as usize;
    let (head, len) = if l < 0x80 { (2, l) } else {
        let n = l & 0x7f;
        (2 + n, b.get(2..2 + n)?.iter().try_fold(0usize, |v, x| v.checked_mul(256)?.checked_add(*x as usize))?)
    };
    b.get(..head.checked_add(len)?)
}

/// «адрес:порт»; порта может не быть — 443.
fn addr(s: &str) -> (String, u16) {
    let s = s.trim();
    match s.rsplit_once(':') {
        // «2001:db8::1» без скобок — это адрес целиком, а не адрес и порт.
        Some((h, p)) if !h.contains(':') || h.ends_with(']') => match p.parse() {
            Ok(p) => (h.to_string(), p),
            Err(_) => (s.to_string(), 443),
        },
        _ => (s.to_string(), 443),
    }
}

/// `tt://?…` — по точке на каждый адрес сервера.
pub fn parse_trusttunnel(s: &str) -> Vec<Result<Endpoint, String>> {
    trusttunnel(s).map_or_else(|e| vec![Err(e)], |v| v.into_iter().map(Ok).collect())
}

fn trusttunnel(s: &str) -> Result<Vec<Endpoint>, String> {
    use base64::Engine as _;
    let bad = || "ссылка tt:// повреждена — скопируйте её целиком".to_string();
    let body = s.trim().trim_start_matches("tt://").trim_start_matches(['/', '?']).trim_end_matches('=');
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(body).map_err(|_| bad())?;
    let f = tlv(&raw).ok_or_else(bad)?;
    let get = |t: u64| f.iter().rev().find(|(x, _)| *x == t).map(|(_, v)| *v);
    let text = |t: u64| get(t).and_then(|v| String::from_utf8(v.to_vec()).ok()).filter(|v| !v.is_empty());
    let on = |t: u64| get(t) == Some(&[1]);

    let (Some(hostname), Some(user), Some(pass)) = (text(0x01), text(0x05), text(0x06)) else {
        return Err(if get(0x0e).is_some() {
            "в ссылке tt:// только адрес подписки — попросите ссылку с адресом сервера и паролем".into()
        } else {
            bad()
        });
    };
    let h3 = get(0x09) == Some(&[2]);
    let addrs: Vec<String> = f.iter().filter(|(t, _)| *t == 0x02).filter_map(|(_, v)| String::from_utf8(v.to_vec()).ok()).filter(|a| !a.trim().is_empty()).collect();
    if addrs.is_empty() {
        return Err("в ссылке tt:// нет адреса сервера".into());
    }
    let many = addrs.len() > 1;
    Ok(addrs
        .iter()
        .map(|a| {
            let (host, port) = addr(a);
            let mut ep = Endpoint::new(Kind::Trusttunnel, &host, port);
            ep.secrets.insert("username".into(), json!(user));
            ep.secrets.insert("password".into(), json!(pass));
            ep.params.insert("health-check".into(), json!(true));
            // Провайдеру показываем одно имя, а сертификат сверяем с другим.
            match text(0x03).filter(|x| *x != hostname) {
                Some(sni) => {
                    ep.params.insert("sni".into(), json!(sni));
                    ep.params.insert("name-cert-verify".into(), json!(hostname));
                }
                None => {
                    ep.params.insert("sni".into(), json!(hostname));
                }
            }
            if on(0x07) {
                ep.params.insert("skip-cert-verify".into(), json!(true));
            }
            // Свой сертификат сервера вложен в ссылку — закрепляем именно его.
            if let Some(der) = get(0x08).and_then(first_der) {
                ep.params.insert("fingerprint".into(), json!(Sha256::digest(der).iter().map(|b| format!("{b:02x}")).collect::<String>()));
            }
            if h3 {
                ep.params.insert("quic".into(), json!(true));
            } else {
                let fp = match get(0x10) { Some([2]) => "safari", Some([3]) => "firefox", _ => "chrome" };
                ep.params.insert("client-fingerprint".into(), json!(fp));
            }
            let name = text(0x0c).unwrap_or_else(|| ep.summary());
            ep.label = if many { format!("{name} · {host}") } else { name };
            ep
        })
        .collect())
}

// ─── MASQUE (Cloudflare WARP) ────────────────────────────────────

/// `config.json` от usque → две точки: HTTP/3 (быстрее) и HTTP/2 (там, где UDP
/// режут). Ключ доступа к учётной записи WARP из файла не берём — он не нужен.
pub fn parse_usque(j: &Value) -> Vec<Result<Endpoint, String>> {
    let t = |k: &str| j[k].as_str().map(str::trim).filter(|v| !v.is_empty());
    let (Some(private), Some(public), Some(ip)) = (t("private_key"), t("endpoint_pub_key"), t("ipv4")) else {
        return vec![Err("файл usque без ключей — сначала выполните в ней register".into())];
    };
    let public: String = public.lines().filter(|l| !l.starts_with("-----")).map(str::trim).collect();
    let make = |server: &str, h2: bool| {
        let mut ep = Endpoint::new(Kind::Masque, server, 443);
        ep.secrets.insert("private-key".into(), json!(private));
        ep.params.insert("public-key".into(), json!(public));
        ep.params.insert("ip".into(), json!(format!("{ip}/32")));
        if let Some(v6) = t("ipv6") {
            ep.params.insert("ipv6".into(), json!(format!("{v6}/128")));
        }
        ep.params.insert("mtu".into(), json!(1280));
        if h2 {
            ep.params.insert("network".into(), json!("h2"));
        }
        ep.label = format!("Cloudflare WARP · {}", if h2 { "HTTP/2" } else { "HTTP/3" });
        ep
    };
    let mut v = vec![];
    if let Some(a) = t("endpoint_v4") {
        v.push(Ok(make(a, false)));
    }
    // Своего адреса для HTTP/2 в старых файлах нет — берём тот же, что usque.
    v.push(Ok(make(t("endpoint_h2_v4").unwrap_or("162.159.198.2"), true)));
    v
}

#[cfg(test)]
mod tests {
    use super::super::proto::{parse, parse_many, to_mihomo};
    use super::*;

    #[test]
    fn anytls_link() {
        let e = parse("anytls://let%40me@example.com/?sni=real.example.com&insecure=1#%D0%94%D0%BE%D0%BC").unwrap();
        assert_eq!((e.kind, e.server.as_str(), e.port, e.label.as_str()), (Kind::Anytls, "example.com", 443, "Дом"));
        assert_eq!((e.secrets["password"].as_str(), e.params["sni"].as_str()), (Some("let@me"), Some("real.example.com")));
        let m = to_mihomo(&e, "p");
        assert_eq!((m["type"].as_str(), m["udp"].as_bool(), m["skip-cert-verify"].as_bool()), (Some("anytls"), Some(true), Some(true)));
        assert_eq!(parse("anytls://0fdf@[2001:db8::615]:8964/?insecure=1").unwrap().server, "2001:db8::615");
        assert!(parse("anytls://example.com").is_err());
    }

    /// Ссылка, собранная по описанию формата: поля — метка, длина, значение.
    fn tt(fields: &[(u8, &[u8])]) -> String {
        use base64::Engine as _;
        let mut b = vec![];
        for (t, v) in fields {
            b.push(*t);
            if v.len() < 64 { b.push(v.len() as u8) } else { b.extend((0x4000u16 | v.len() as u16).to_be_bytes()) }
            b.extend(*v);
        }
        format!("tt://?{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b))
    }

    #[test]
    fn trusttunnel_link() {
        // «Сертификат»: SEQUENCE длиной 200 и второй за ним — закрепляется первый.
        let mut cert = vec![0x30, 0x81, 200];
        cert.extend([7u8; 200]);
        let pin: String = Sha256::digest(&cert).iter().map(|b| format!("{b:02x}")).collect();
        cert.extend([0x30, 1, 0]);
        let l = tt(&[(0, &[1]), (1, b"vpn.example.com"), (2, b"203.0.113.7:8443"), (2, b"[2001:db8::7]:443"), (3, b"cdn.example.com"), (5, b"u1"), (6, b"pw"), (8, &cert), (9, &[1]), (0x0c, "Мой".as_bytes()), (0x3e, b"x")]);
        let v: Vec<Endpoint> = parse_many(&l).into_iter().map(|r| r.unwrap()).collect();
        assert_eq!(v.iter().map(|e| (e.server.as_str(), e.port)).collect::<Vec<_>>(), [("203.0.113.7", 8443), ("2001:db8::7", 443)]);
        assert_eq!(v[0].label, "Мой · 203.0.113.7");
        assert_eq!(v[0].params["fingerprint"], pin);
        assert_eq!((v[0].params["sni"].as_str(), v[0].params["name-cert-verify"].as_str()), (Some("cdn.example.com"), Some("vpn.example.com")));
        assert!(!v[0].over_udp() && to_mihomo(&v[0], "p")["type"] == "trusttunnel");
        // HTTP/3 — по UDP; отпечаток браузера ему не нужен.
        let h3 = parse(&tt(&[(1, b"a.example"), (2, b"a.example"), (5, b"u"), (6, b"p"), (9, &[2])])).unwrap();
        assert!(h3.over_udp() && h3.port == 443 && !h3.params.contains_key("client-fingerprint"));
        assert!(h3.summary().contains("HTTP/3"), "{}", h3.summary());
        // Только подписка, обрезанная ссылка, мусор.
        assert!(parse(&tt(&[(0x0e, b"https://sub.example/x")])).unwrap_err().contains("подписки"));
        assert!(parse(&l[..l.len() - 9]).is_err() && parse("tt://?!!").is_err());
    }

    #[test]
    fn usque_config() {
        let c = r#"{"private_key":"MHcCAQ==","endpoint_v4":"162.159.198.1","endpoint_v6":"2606:4700:103::","endpoint_pub_key":"-----BEGIN PUBLIC KEY-----\nMFkw\nEwYH\n-----END PUBLIC KEY-----\n","access_token":"СЕКРЕТ","ipv4":"172.16.0.2","ipv6":"2606:4700:110::1"}"#;
        let v: Vec<Endpoint> = parse_many(c).into_iter().map(|r| r.unwrap()).collect();
        assert_eq!(v.iter().map(|e| (e.server.as_str(), e.over_udp())).collect::<Vec<_>>(), [("162.159.198.1", true), ("162.159.198.2", false)]);
        let m = to_mihomo(&v[1], "p");
        assert_eq!((m["type"].as_str(), m["network"].as_str(), m["public-key"].as_str(), m["ip"].as_str()), (Some("masque"), Some("h2"), Some("MFkwEwYH"), Some("172.16.0.2/32")));
        assert_eq!(m["remote-dns-resolve"], true);
        assert!(!serde_json::to_string(&v).unwrap().contains("СЕКРЕТ"), "ключ учётной записи не сохраняем");
        assert!(parse_many("{\"a\":1}")[0].is_err());
    }
}
