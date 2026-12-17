import type { StoredState } from "../background";

const statusBadge = document.getElementById("status-badge")!;
const errorBox = document.getElementById("error-box")!;
const pairView = document.getElementById("pair-view")!;
const pairedView = document.getElementById("paired-view")!;

const pairForm = document.getElementById("pair-form") as HTMLFormElement;
const pairCodeInput = document.getElementById("pair-code") as HTMLInputElement;
const browserNameInput = document.getElementById("browser-name") as HTMLInputElement;
const serverUrlInput = document.getElementById("server-url") as HTMLInputElement;
const pairBtn = document.getElementById("pair-btn") as HTMLButtonElement;

const pairedName = document.getElementById("paired-name")!;
const pairedServer = document.getElementById("paired-server")!;
const reconnectBtn = document.getElementById("reconnect-btn") as HTMLButtonElement;
const unpairBtn = document.getElementById("unpair-btn") as HTMLButtonElement;

function render(state: StoredState) {
  statusBadge.className = "badge";
  if (state.status === "connected") {
    statusBadge.textContent = "Connected";
    statusBadge.classList.add("badge-ok");
  } else if (state.status === "connecting") {
    statusBadge.textContent = "Connecting...";
    statusBadge.classList.add("badge-warn");
  } else if (state.status === "disconnected") {
    statusBadge.textContent = "Disconnected";
    statusBadge.classList.add("badge-warn");
  } else {
    statusBadge.textContent = "Not paired";
    statusBadge.classList.add("badge-muted");
  }

  if (state.lastError) {
    errorBox.textContent = state.lastError;
    errorBox.classList.remove("hidden");
  } else {
    errorBox.textContent = "";
    errorBox.classList.add("hidden");
  }

  if (state.deviceToken) {
    pairView.classList.add("hidden");
    pairedView.classList.remove("hidden");
    pairedName.textContent = state.browserName;
    pairedServer.textContent = state.serverWsUrl;
  } else {
    pairedView.classList.add("hidden");
    pairView.classList.remove("hidden");
    if (!browserNameInput.value) browserNameInput.value = state.browserName;
    if (!serverUrlInput.value) serverUrlInput.value = state.serverWsUrl;
  }
}

pairForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  pairBtn.disabled = true;
  pairBtn.textContent = "Pairing...";
  try {
    const res = (await browser.runtime.sendMessage({
      type: "pair",
      code: pairCodeInput.value,
      browserName: browserNameInput.value,
      serverWsUrl: serverUrlInput.value,
    })) as { ok: boolean; error?: string; state?: StoredState };
    if (res?.state) render(res.state);
    if (res?.ok) {
      pairCodeInput.value = "";
    }
  } finally {
    pairBtn.disabled = false;
    pairBtn.textContent = "Pair Browser";
  }
});

reconnectBtn.addEventListener("click", async () => {
  reconnectBtn.disabled = true;
  try {
    const res = (await browser.runtime.sendMessage({ type: "reconnect" })) as {
      state?: StoredState;
    };
    if (res?.state) render(res.state);
  } finally {
    reconnectBtn.disabled = false;
  }
});

unpairBtn.addEventListener("click", async () => {
  unpairBtn.disabled = true;
  try {
    const res = (await browser.runtime.sendMessage({ type: "unpair" })) as {
      state?: StoredState;
    };
    if (res?.state) render(res.state);
  } finally {
    unpairBtn.disabled = false;
  }
});

browser.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "state_changed" && msg.state) {
    render(msg.state as StoredState);
  }
});

void browser.runtime.sendMessage({ type: "get_state" }).then((state) => {
  if (state) render(state as StoredState);
});
