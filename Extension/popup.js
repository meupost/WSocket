"use strict";

const WA_URL = "https://web.whatsapp.com/";
const $ = (id) => document.getElementById(id);

let waTabId = null;
let migrating = false;

const STATUS_LABELS = {
  open: "Conectado",
  connecting: "Conectando…",
  reconnecting: "Reconectando…",
  awaiting_link: "Aguardando configuração",
  awaiting_capture: "Aguardando WhatsApp Web",
  importing: "Importando sessão…",
  passkey_required: "Passkey no browser",
  error: "Erro",
  logged_out: "Deslogado",
  offline: "Offline",
  idle: "Inativo",
};

function normalizeBase(url) {
  return String(url || "")
    .trim()
    .replace(/\/+$/, "");
}

function serverPattern(serverBase) {
  const u = new URL(serverBase);
  return `${u.protocol}//${u.host}/*`;
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function showMsg(text, ok) {
  const el = $("formMsg");
  el.hidden = false;
  el.textContent = text;
  el.className = "msg " + (ok ? "ok" : "err");
}

function showCaptureError(text) {
  const el = $("captureError");
  if (!text) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.textContent = text;
}

function setBadge(connected, status) {
  const el = $("connBadge");
  if (connected) {
    el.textContent = "Online";
    el.className = "badge on";
  } else if (status === "awaiting_capture" || status === "connecting" || status === "importing") {
    el.textContent = "Aguardando";
    el.className = "badge wait";
  } else {
    el.textContent = "Desconectado";
    el.className = "badge off";
  }
}

function showConfiguredUI(show) {
  $("waCard").hidden = !show;
  $("statusCard").hidden = !show;
}

async function getWaTab() {
  const tabs = await chrome.tabs.query({ url: "https://web.whatsapp.com/*" });
  return tabs[0] || null;
}

/** Roda no MAIN world — detecta login via last-wid-md (como wa-web-dump). */
function probeWaLogin() {
  try {
    let wid = null;
    try {
      wid = JSON.parse(localStorage.getItem("last-wid-md") || "null");
    } catch {}
    return { loggedIn: !!wid, wid: wid || null };
  } catch (e) {
    return { loggedIn: false, error: e.message };
  }
}

async function updatePermUi(serverBase) {
  const row = $("permRow");
  const msg = $("permMsg");
  const btn = $("btnAuthorize");
  if (!serverBase) {
    row.hidden = true;
    return false;
  }
  try {
    const pattern = serverPattern(serverBase);
    row.hidden = false;
    const has = await chrome.permissions.contains({ origins: [pattern] });
    if (has) {
      msg.textContent = "✓ Servidor autorizado";
      msg.className = "perm-ok";
      btn.hidden = true;
      return true;
    }
    msg.textContent = "Autorize o servidor para enviar a sessão.";
    msg.className = "perm-warn";
    btn.hidden = false;
    return false;
  } catch {
    row.hidden = true;
    return false;
  }
}

async function ensureServerPermission(serverBase) {
  const pattern = serverPattern(serverBase);
  if (await chrome.permissions.contains({ origins: [pattern] })) return true;
  const granted = await chrome.permissions.request({ origins: [pattern] });
  await updatePermUi(serverBase);
  if (!granted) throw new Error("Permissão negada para acessar " + serverBase);
  await delay(400);
  return true;
}

async function sendWithRetry(url, opts, attempts = 4) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, opts);
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await delay(350 * (i + 1));
    }
  }
  throw lastErr;
}

async function validateKey(serverBase, key) {
  const res = await sendWithRetry(serverBase + "/api/keys/" + encodeURIComponent(key) + "/validate");
  const data = await res.json();
  if (!res.ok || !data.valid) throw new Error(data.error || "Chave inválida");
  return data;
}

function renderStatus(data) {
  $("instId").textContent = data.instanceId || data.id || "—";
  $("instStatus").textContent = STATUS_LABELS[data.status] || data.status || "—";
  $("instUser").textContent = data.user || "—";
  setBadge(Boolean(data.connected), data.status);
}

/** Injeta dump no MAIN world e executa waWebDump (acessa __d / módulos internos). */
async function runDumpOnTab(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["inject-dump.js"],
    world: "MAIN",
  });

  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: async () => {
      try {
        if (typeof window.waWebDump !== "function") {
          return { error: "waWebDump indisponível — recarregue a aba do WhatsApp (F5)" };
        }
        const dump = await window.waWebDump();
        if (!dump?.device) return { error: "Dump vazio" };
        return { dump, summary: {
          meJid: dump.device.meJid,
          hasNoiseKey: !!dump.device.noiseKey,
          hasIdentityKey: !!dump.device.identityKey,
        }};
      } catch (e) {
        return { error: e?.message || String(e) };
      }
    },
  });

  if (!result) throw new Error("Dump não retornou dados");
  if (result.error) throw new Error(result.error);
  if (!result.dump?.device?.noiseKey) {
    throw new Error("noiseKey ausente — aguarde o WhatsApp carregar ou recarregue a aba (F5)");
  }
  return result;
}

async function submitCapture(serverBase, pairToken, dump) {
  const url = serverBase + "/api/pair/" + encodeURIComponent(pairToken) + "/capture";
  const res = await sendWithRetry(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(dump),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Erro HTTP " + res.status);
  return data;
}

/** Aguarda socket online na API antes de limpar o browser local. */
async function waitServerOnline(serverBase, key, timeoutMs = 90000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const data = await validateKey(serverBase, key);
    if (data.connected && data.status === "open") return data;
    await delay(1500);
  }
  throw new Error("Servidor não ficou online a tempo — sessão local não foi limpa");
}

/**
 * MAIN world — apaga storage local SEM logout (credenciais seguem válidas na API).
 * Espelha wa-web-dump/clearWaStorage.
 */
async function clearWaLocalStorage() {
  const deleted = [];
  const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
  try {
    let names = [];
    try {
      if (indexedDB.databases) names = (await indexedDB.databases()).map((d) => d.name).filter(Boolean);
    } catch {}
    const known = ["signal-storage", "wawc_db_enc", "model-storage", "wawc-db", "wam"];
    for (const name of Array.from(new Set(names.concat(known)))) {
      await withTimeout(
        new Promise((res) => {
          const req = indexedDB.deleteDatabase(name);
          req.onsuccess = () => res();
          req.onerror = () => res();
          req.onblocked = () => res();
        }),
        1500
      );
      deleted.push(name);
    }
    try {
      localStorage.clear();
    } catch {}
    try {
      sessionStorage.clear();
    } catch {}
    try {
      if (self.caches) for (const k of await caches.keys()) await caches.delete(k);
    } catch {}
    try {
      if (navigator.serviceWorker) {
        const regs = await navigator.serviceWorker.getRegistrations();
        for (const r of regs) await r.unregister();
      }
    } catch {}
    return { ok: true, deleted };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

async function wipeWaTab(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: clearWaLocalStorage,
  });
  await chrome.tabs.reload(tabId);
  return result;
}

async function refreshWaState() {
  const cfg = await chrome.storage.local.get(["serverBase", "pairToken", "captureSent", "lastCaptureError"]);
  if (!cfg.serverBase || !cfg.pairToken) return;

  showConfiguredUI(true);
  showCaptureError(cfg.lastCaptureError);
  await updatePermUi(cfg.serverBase);

  const el = $("waStatusText");
  const tab = await getWaTab();
  waTabId = tab?.id || null;

  if (!tab) {
    el.textContent = "WhatsApp Web não está aberto.";
    el.className = "wa-status off";
    $("btnOpenWa").hidden = false;
    $("btnCapture").hidden = true;
    $("waHint").hidden = false;
    return;
  }

  $("btnOpenWa").hidden = true;
  $("waHint").hidden = true;

  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: probeWaLogin,
    });

    if (result?.loggedIn) {
      if (cfg.captureSent) {
        el.textContent = "Sessão enviada — aba local limpa, conexão ativa no servidor.";
        el.className = "wa-status ok";
        $("btnCapture").hidden = true;
      } else {
        el.textContent = "Logado no WhatsApp Web — pronto para enviar sessão.";
        el.className = "wa-status wait";
        $("btnCapture").hidden = false;
      }
    } else {
      el.textContent = "WhatsApp Web aberto — faça login (QR, passkey ou Bluetooth).";
      el.className = "wa-status wait";
      $("btnCapture").hidden = true;
    }
  } catch {
    el.textContent = "WhatsApp Web aberto — recarregue a aba (F5) se acabou de instalar a extensão.";
    el.className = "wa-status wait";
    $("btnCapture").hidden = true;
  }

  try {
    const data = await validateKey(cfg.serverBase, cfg.pairToken);
    renderStatus(data);
  } catch {
    /* ignore poll errors */
  }
}

async function runMigration(force) {
  if (migrating) return;
  migrating = true;
  $("btnCapture").disabled = true;
  showCaptureError(null);

  try {
    const cfg = await chrome.storage.local.get(["serverBase", "pairToken", "captureSent"]);
    const serverBase = normalizeBase(cfg.serverBase);
    const key = cfg.pairToken;

    if (!serverBase || !key) throw new Error("Configure URL e chave primeiro");
    if (cfg.captureSent && !force) throw new Error("Sessão já enviada");

    showMsg("Autorizando servidor…", true);
    await ensureServerPermission(serverBase);

    showMsg("Validando chave…", true);
    const validated = await validateKey(serverBase, key);
    renderStatus(validated);

    const tab = await getWaTab();
    if (!tab) throw new Error("Abra o WhatsApp Web e faça login");

    const [{ result: login }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: probeWaLogin,
    });
    if (!login?.loggedIn) throw new Error("WhatsApp Web aberto mas sem login detectado");

    showMsg("Extraindo sessão na aba do WhatsApp…", true);
    const { dump } = await runDumpOnTab(tab.id);

    showMsg("Enviando para o servidor…", true);
    try {
      await fetch(serverBase + "/api/pair/" + encodeURIComponent(key) + "/register", { method: "POST" });
    } catch {
      /* optional */
    }

    const data = await submitCapture(serverBase, key, dump);

    showMsg("Aguardando conexão online no servidor…", true);
    const online = await waitServerOnline(serverBase, key);

    await chrome.storage.local.set({
      captureSent: true,
      lastCaptureAt: Date.now(),
      instanceId: online.id || online.instanceId,
      lastCaptureError: null,
    });

    chrome.runtime.sendMessage({ type: "CAPTURE_OK", sessionId: online.id });

    showMsg("Conexão online — limpando sessão local…", true);
    const wipe = await wipeWaTab(tab.id);
    if (wipe?.ok === false) {
      showMsg(
        "Sessão enviada, mas falha ao limpar local: " + (wipe.error || "?") + ". Feche a aba manualmente.",
        false
      );
    } else {
      showMsg(
        "Pronto! Servidor online e sessão local limpa. A aba recarregou no QR — use só a API agora.",
        true
      );
    }

    renderStatus(online);
    await refreshWaState();
  } catch (err) {
    const msg = err?.message || String(err);
    await chrome.storage.local.set({ captureSent: false, lastCaptureError: msg });
    chrome.runtime.sendMessage({ type: "CAPTURE_ERR", error: msg });
    showMsg("Erro: " + msg, false);
    showCaptureError(msg);
  } finally {
    migrating = false;
    $("btnCapture").disabled = false;
  }
}

async function loadSaved() {
  const cfg = await chrome.storage.local.get(["serverBase", "pairToken"]);
  if (cfg.serverBase) $("serverUrl").value = cfg.serverBase;
  if (cfg.pairToken) $("connectionKey").value = cfg.pairToken;
  if (cfg.serverBase && cfg.pairToken) {
    showConfiguredUI(true);
    await updatePermUi(normalizeBase(cfg.serverBase));
    refreshWaState();
  }
}

$("btnValidate").addEventListener("click", async () => {
  const serverBase = normalizeBase($("serverUrl").value);
  const key = $("connectionKey").value.trim();
  if (!serverBase) return showMsg("Informe a URL do servidor.", false);
  if (!key) return showMsg("Informe a chave de conexão.", false);

  $("btnValidate").disabled = true;
  try {
    await ensureServerPermission(serverBase);
    const data = await validateKey(serverBase, key);
    await chrome.storage.local.set({
      serverBase,
      pairToken: key,
      captureSent: data.connected ? true : false,
      instanceId: data.instanceId,
      lastCaptureError: null,
      updatedAt: Date.now(),
    });
    showMsg("Chave válida — " + data.instanceId, true);
    showConfiguredUI(true);
    renderStatus(data);
    await refreshWaState();
  } catch (err) {
    showMsg(err.message || String(err), false);
  } finally {
    $("btnValidate").disabled = false;
  }
});

$("btnClear").addEventListener("click", async () => {
  await chrome.storage.local.remove(["serverBase", "pairToken", "captureSent", "instanceId", "lastCaptureError"]);
  $("serverUrl").value = "";
  $("connectionKey").value = "";
  showConfiguredUI(false);
  $("formMsg").hidden = true;
  showCaptureError(null);
  $("permRow").hidden = true;
});

$("btnAuthorize").addEventListener("click", async () => {
  const serverBase = normalizeBase($("serverUrl").value);
  if (!serverBase) return showMsg("Informe a URL do servidor.", false);
  try {
    await ensureServerPermission(serverBase);
    showMsg("Servidor autorizado.", true);
  } catch (err) {
    showMsg(err.message, false);
  }
});

$("btnOpenWa").addEventListener("click", async () => {
  const tab = await getWaTab();
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: WA_URL });
  }
  setTimeout(refreshWaState, 800);
});

$("btnCapture").addEventListener("click", () => runMigration(true));

$("serverUrl").addEventListener("input", () => {
  const base = normalizeBase($("serverUrl").value);
  if (base) updatePermUi(base);
});

loadSaved();
setInterval(refreshWaState, 4000);
