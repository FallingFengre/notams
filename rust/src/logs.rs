//! Thread-safe in-memory log capture ring buffer matching `service/server.py::LogCapture`.

use chrono::Local;
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

const MAX_LOGS: usize = 1000;

#[derive(Debug, Clone, Serialize)]
pub struct LogEntry {
    pub timestamp: String,
    pub level: String,
    pub message: String,
}

#[derive(Debug, Clone, Default)]
pub struct LogCapture {
    inner: Arc<Mutex<VecDeque<LogEntry>>>,
}

impl LogCapture {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(VecDeque::with_capacity(256))),
        }
    }

    pub fn add_log(&self, message: impl AsRef<str>, default_level: &str) {
        let msg = message.as_ref().trim().to_string();
        if msg.is_empty() {
            return;
        }
        let upper = msg.to_uppercase();
        let level = if msg.contains("[错误]") || upper.contains("ERROR") || msg.contains("Traceback")
        {
            "ERROR"
        } else if msg.contains("[警告]") || upper.contains("WARN") {
            "WARNING"
        } else {
            default_level
        };

        let timestamp = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
        let entry = LogEntry {
            timestamp,
            level: level.to_string(),
            message: msg,
        };
        if let Ok(mut guard) = self.inner.lock() {
            if guard.len() >= MAX_LOGS {
                guard.pop_front();
            }
            guard.push_back(entry);
        }
    }

    pub fn info(&self, message: impl AsRef<str>) {
        let s = message.as_ref();
        println!("{s}");
        self.add_log(s, "INFO");
    }

    pub fn warn(&self, message: impl AsRef<str>) {
        let s = message.as_ref();
        eprintln!("{s}");
        self.add_log(s, "WARNING");
    }

    pub fn error(&self, message: impl AsRef<str>) {
        let s = message.as_ref();
        eprintln!("{s}");
        self.add_log(s, "ERROR");
    }

    pub fn get_logs(&self) -> Vec<LogEntry> {
        self.inner
            .lock()
            .map(|g| g.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.clear();
        }
    }
}
