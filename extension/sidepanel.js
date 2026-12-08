const frame = document.getElementById("frame");
const setup = document.getElementById("setup");
const urlEl = document.getElementById("url");
const passwordValueEl = document.getElementById("passwordValue");
const label = document.getElementById("label");
const dot = document.getElementById("dot");
const copyPasswordButton = document.getElementById("copyPassword");

let server = null;

function ask(host, message) {
  return new Promise((resolve) => {
    chrome.runtime.sendNativeMessage(host, message, (response) => {
      const error = chrome.runtime.lastError;
      resolve(error ? { ok: false, error: error.message } : response || { ok: false });
    });
  });
}

async function bridgeStatus() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "status" }, (status) => resolve(status || {}));
  });
}

function flash(button, label, restore) {
  button.textContent = label;
  setTimeout(() => {
    button.textContent = restore;
  }, 1500);
}

async function boot() {
  const status = await bridgeStatus();
  dot.classList.toggle("on", !!status.connected);
  label.textContent = status.connected ? `OpenCode · bridge v${status.version}` : "OpenCode · bridge offline";

  server = await ask("com.opencode.browser", { type: "server" });
  if (!server.ok) {
    setup.hidden = false;
    urlEl.textContent = server.error || "opencode service is not running";
    passwordValueEl.textContent = "run: opencode service start";
    return;
  }

  urlEl.textContent = server.url;
  passwordValueEl.textContent = server.password ? "••••••••" : "none";
  passwordValueEl.dataset.value = server.password || "";

  // Persist the last good URL so the panel comes back to the same server.
  const stored = await chrome.storage.local.get(["panelUrl"]);
  if (stored.panelUrl !== server.url) {
    await chrome.storage.local.set({ panelUrl: server.url });
  }
  frame.src = server.url;
}

document.getElementById("reload").addEventListener("click", boot);

copyPasswordButton.addEventListener("click", async () => {
  if (!server?.ok) server = await ask("com.opencode.browser", { type: "server" });
  if (!server?.ok || !server.password) {
    flash(copyPasswordButton, "No password", "Password");
    return;
  }
  await navigator.clipboard.writeText(server.password);
  flash(copyPasswordButton, "Copied", "Password");
});

document.getElementById("open").addEventListener("click", () => {
  if (server?.url) window.open(server.url, "_blank");
});

document.getElementById("copy").addEventListener("click", async () => {
  const value = passwordValueEl.dataset.value || "";
  if (!value) return;
  await navigator.clipboard.writeText(value);
  flash(document.getElementById("copy"), "Copied", "Copy");
});

boot();
setInterval(async () => {
  const status = await bridgeStatus();
  dot.classList.toggle("on", !!status.connected);
  label.textContent = status.connected ? `OpenCode · bridge v${status.version}` : "OpenCode · bridge offline";
}, 5000);
