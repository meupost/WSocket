(function () {
  const parts = location.pathname.split("/").filter(Boolean);
  const token = parts[parts.length - 1];
  if (!token || token === "conectar") return;

  const serverBase = location.origin;
  chrome.storage.local.set({
    pairToken: token,
    serverBase,
    captureSent: false,
    updatedAt: Date.now(),
  });

  window.postMessage({ type: "CONECTOR_EXT_READY" }, "*");

  window.addEventListener("message", (e) => {
    if (e.source !== window) return;
    if (e.data?.type === "CONECTOR_PING") {
      window.postMessage({ type: "CONECTOR_PONG" }, "*");
    }
  });
})();
