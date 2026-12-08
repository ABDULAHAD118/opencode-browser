const dot = document.getElementById("dot");
const stateEl = document.getElementById("state");
const versionEl = document.getElementById("version");
const tabsEl = document.getElementById("tabs");
const errorEl = document.getElementById("error");

function render(status) {
  const connected = !!status.connected;
  dot.classList.toggle("on", connected);
  stateEl.textContent = connected ? "Connected to OpenCode" : "Not connected";
  versionEl.textContent = status.version || "?";
  tabsEl.textContent = String((status.cdpTabs || []).length);
  errorEl.textContent = connected ? "" : status.lastError || "";
}

function refresh() {
  chrome.runtime.sendMessage({ type: "status" }, (status) => {
    if (status) render(status);
  });
}

document.getElementById("connect").addEventListener("click", () => {
  stateEl.textContent = "Connecting…";
  chrome.runtime.sendMessage({ type: "connect" }, (result) => {
    if (result && result.ok === false) {
      stateEl.textContent = "Not connected";
      errorEl.textContent = result.error || "";
      return;
    }
    setTimeout(refresh, 600);
  });
});

document.getElementById("panel").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  chrome.sidePanel.open(tab ? { windowId: tab.windowId } : {}).catch((error) => {
    errorEl.textContent = String(error?.message || error);
  });
});

refresh();
setInterval(refresh, 1500);
