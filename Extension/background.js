const PANEL_WINDOW_ID = "panelWindowId";
const PANEL_WIDTH = 380;
const PANEL_HEIGHT = 680;

async function getPanelWindowId() {
  const data = await chrome.storage.session.get(PANEL_WINDOW_ID);
  return data[PANEL_WINDOW_ID] ?? null;
}

async function clearPanelWindowId() {
  await chrome.storage.session.remove(PANEL_WINDOW_ID);
}

async function panelWindowExists(windowId) {
  if (!windowId) return false;
  try {
    await chrome.windows.get(windowId);
    return true;
  } catch {
    return false;
  }
}

async function openPanelWindow() {
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL("popup.html"),
    type: "popup",
    width: PANEL_WIDTH,
    height: PANEL_HEIGHT,
    focused: true,
  });
  await chrome.storage.session.set({ [PANEL_WINDOW_ID]: win.id });
  return win;
}

async function closePanelWindow(windowId) {
  try {
    await chrome.windows.remove(windowId);
  } catch {
    /* already closed */
  }
  await clearPanelWindowId();
}

chrome.action.onClicked.addListener(async () => {
  const windowId = await getPanelWindowId();
  if (await panelWindowExists(windowId)) {
    await closePanelWindow(windowId);
    return;
  }
  await clearPanelWindowId();
  await openPanelWindow();
});

chrome.windows.onRemoved.addListener(async (removedId) => {
  const windowId = await getPanelWindowId();
  if (windowId === removedId) await clearPanelWindowId();
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "CAPTURE_OK") {
    chrome.storage.local.set({ captureSent: true, lastCaptureError: null });
    chrome.action.setBadgeText({ text: "OK" });
    chrome.action.setBadgeBackgroundColor({ color: "#25D366" });
  }
  if (msg?.type === "CAPTURE_ERR") {
    chrome.storage.local.set({ captureSent: false, lastCaptureError: msg.error });
    chrome.action.setBadgeText({ text: "!" });
    chrome.action.setBadgeBackgroundColor({ color: "#E53935" });
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.pairToken || changes.serverBase)) {
    chrome.action.setBadgeText({ text: "" });
  }
});
