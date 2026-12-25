// Says that the page and the Rust side can reach each other.
window.__TAURI__.core.invoke('page_loaded', { agent: navigator.userAgent });
