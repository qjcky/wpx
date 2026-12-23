//! ИИ-инструменты в терминале (Claude Code, Codex, Gemini CLI…): правило
//! «инструмент → путь» одним щелчком. По имени файла их не поймать: в Linux
//! Claude Code — файл `…/claude/versions/2.1.0` (имя процесса — номер версии),
//! а Gemini CLI и другие на Node — просто `node`. Поэтому правило собирается
//! из трёх частей: имя процесса, папка установки и адреса самого сервиса.
//! Адреса действуют и на браузер — вход в аккаунт и терминал видны с одного IP.

use std::path::{Path, PathBuf};

pub struct Tool {
    pub id: &'static str,
    pub title: &'static str,
    /// Команда в терминале — по ней видно, что инструмент установлен.
    pub cmd: &'static str,
    /// Имена процессов без `.exe`.
    names: &'static [&'static str],
    /// Папка установки внутри пути процесса, через «/»: своя сборка с чужим
    /// именем файла (номер версии, `node`).
    dirs: &'static [&'static str],
    pub domains: &'static [&'static str],
}

pub const TOOLS: &[Tool] = &[
    Tool {
        id: "claude-code",
        title: "Claude Code",
        cmd: "claude",
        names: &["claude"],
        dirs: &["claude/versions", ".claude/downloads", "@anthropic-ai/claude-code"],
        domains: &["anthropic.com", "claude.ai", "claude.com", "claudeusercontent.com"],
    },
    Tool {
        id: "codex",
        title: "Codex",
        cmd: "codex",
        names: &["codex"],
        dirs: &["@openai/codex"],
        domains: &["openai.com", "chatgpt.com", "oaistatic.com", "oaiusercontent.com"],
    },
    Tool {
        id: "gemini-cli",
        title: "Gemini CLI",
        cmd: "gemini",
        names: &["gemini"],
        dirs: &["@google/gemini-cli"],
        domains: &["generativelanguage.googleapis.com", "cloudcode-pa.googleapis.com", "aiplatform.googleapis.com", "gemini.google.com", "aistudio.google.com"],
    },
    Tool {
        id: "copilot-cli",
        title: "GitHub Copilot CLI",
        cmd: "copilot",
        names: &["copilot"],
        dirs: &["@github/copilot"],
        domains: &["githubcopilot.com", "copilot-proxy.githubusercontent.com"],
    },
    Tool {
        id: "cursor-cli",
        title: "Cursor",
        cmd: "cursor-agent",
        names: &["cursor", "cursor-agent"],
        dirs: &["cursor-agent/versions"],
        domains: &["cursor.com", "cursor.sh", "cursorapi.com"],
    },
    Tool {
        id: "opencode",
        title: "OpenCode",
        cmd: "opencode",
        names: &["opencode"],
        dirs: &["opencode-ai"],
        domains: &["opencode.ai", "models.dev"],
    },
];

pub fn by_id(id: &str) -> Option<&'static Tool> {
    TOOLS.iter().find(|t| t.id == id)
}

/// Условия mihomo для инструмента: имя процесса, папка установки, адреса.
pub fn matchers(t: &Tool) -> Vec<String> {
    let mut v: Vec<String> = t.names.iter().map(|n| format!("PROCESS-NAME,{}", crate::platform::exe(n))).collect();
    // Разделитель — любой: «\» в Windows, «/» в Linux.
    v.extend(t.dirs.iter().map(|d| format!("PROCESS-PATH-REGEX,(?i)[\\\\/]{}[\\\\/]", d.replace('.', "\\.").replace('/', "[\\\\/]"))));
    v.extend(t.domains.iter().map(|d| format!("DOMAIN-SUFFIX,{d}")));
    v
}

/// Папки, где ищем команду: `PATH` и привычные места установщиков (окно,
/// запущенное из меню, видит не весь `PATH` терминала).
fn bin_dirs() -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if let Some(h) = dirs::home_dir() {
        v.extend([".local/bin", ".npm-global/bin", ".bun/bin", ".opencode/bin", ".claude/local"].iter().map(|d| h.join(d)));
        // nvm: ~/.nvm/versions/node/<версия>/bin
        if let Ok(rd) = std::fs::read_dir(h.join(".nvm/versions/node")) {
            v.extend(rd.flatten().map(|e| e.path().join("bin")));
        }
    }
    if let Some(d) = dirs::data_dir().filter(|_| cfg!(windows)) {
        v.push(d.join("npm"));
    }
    v
}

fn has(dir: &Path, cmd: &str) -> bool {
    let ext: &[&str] = if cfg!(windows) { &[".exe", ".cmd"] } else { &[""] };
    ext.iter().any(|e| dir.join(format!("{cmd}{e}")).is_file())
}

/// Инструмент для окна.
#[derive(serde::Serialize)]
pub struct ToolView {
    id: &'static str,
    title: &'static str,
    /// Команда нашлась на этом ПК.
    found: bool,
    names: &'static [&'static str],
    domains: &'static [&'static str],
}

pub fn list() -> Vec<ToolView> {
    let dirs = bin_dirs();
    TOOLS.iter().map(|t| ToolView { id: t.id, title: t.title, found: dirs.iter().any(|d| has(d, t.cmd)), names: t.names, domains: t.domains }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matchers_cover_name_folder_and_sites() {
        let m = matchers(by_id("claude-code").unwrap());
        assert_eq!(m[0], format!("PROCESS-NAME,{}", crate::platform::exe("claude")));
        assert!(m.contains(&r"PROCESS-PATH-REGEX,(?i)[\\/]claude[\\/]versions[\\/]".to_string()), "{m:?}");
        assert!(m.contains(&"DOMAIN-SUFFIX,anthropic.com".to_string()));
        // В строке правила mihomo запятая — разделитель: лишних быть не должно.
        for t in TOOLS {
            assert!(matchers(t).iter().all(|x| x.matches(',').count() == 1), "{}", t.id);
        }
    }
}
