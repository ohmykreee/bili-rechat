import { ipcRenderer } from "electron";
import { OVERLAY_TITLEBAR_HEIGHT, type OverlayChromeState } from "../shared/types";

const TITLEBAR_STYLE = `
#brx-titlebar {
  position: fixed;
  z-index: 2147483647;
  top: 0;
  right: 0;
  left: 0;
  display: flex;
  box-sizing: border-box;
  height: ${OVERLAY_TITLEBAR_HEIGHT}px;
  align-items: center;
  justify-content: space-between;
  padding: 0 7px 0 14px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  color: #edf6f1;
  background: linear-gradient(180deg, rgba(13, 20, 17, 0.94), rgba(13, 20, 17, 0.78));
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.24);
  backdrop-filter: blur(18px);
  font-family: "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.14s ease;
  user-select: none;
}
#brx-titlebar.brx-visible {
  opacity: 1;
  -webkit-app-region: drag;
}
#brx-titlebar.brx-interactive {
  pointer-events: auto;
}
#brx-titlebar .brx-mode-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
#brx-titlebar .brx-show-icon {
  display: none;
}
#brx-titlebar.brx-auto-hide .brx-hide-icon {
  display: none;
}
#brx-titlebar.brx-auto-hide .brx-show-icon {
  display: inline-flex;
}
#brx-titlebar .brx-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 650;
  letter-spacing: 0.02em;
  white-space: nowrap;
}
#brx-titlebar .brx-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  -webkit-app-region: no-drag;
}
#brx-titlebar .brx-icon-button {
  display: grid;
  width: 30px;
  height: 30px;
  padding: 0;
  place-items: center;
  border: 0;
  border-radius: 8px;
  color: rgba(237, 246, 241, 0.62);
  background: transparent;
  cursor: pointer;
  transition: color 0.14s ease, background 0.14s ease;
}
#brx-titlebar .brx-icon-button:hover {
  color: #ffffff;
  background: rgba(255, 255, 255, 0.1);
}
#brx-titlebar .brx-icon-button.brx-close:hover {
  color: #ffffff;
  background: rgba(239, 96, 96, 0.82);
}
#brx-titlebar #brx-pin[aria-pressed="false"] {
  color: rgba(237, 246, 241, 0.34);
}
#brx-titlebar .brx-icon-button:focus-visible {
  outline: 2px solid #3ddc97;
  outline-offset: 1px;
}
`;

const TITLEBAR_HTML = `
<header id="brx-titlebar" class="brx-visible" aria-hidden="false">
  <div class="brx-brand">
    <span>弹幕层</span>
  </div>
  <div class="brx-actions">
    <button id="brx-pin" class="brx-icon-button" type="button" title="取消置顶" aria-label="取消置顶" aria-pressed="true">
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 17v5"></path>
        <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"></path>
      </svg>
    </button>
    <button id="brx-hide" class="brx-icon-button" type="button" title="隐藏标题栏" aria-label="隐藏标题栏" aria-pressed="false">
      <span class="brx-mode-icon brx-hide-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"></path>
          <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"></path>
          <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"></path>
          <path d="m2 2 20 20"></path>
        </svg>
      </span>
      <span class="brx-mode-icon brx-show-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"></path>
          <circle cx="12" cy="12" r="3"></circle>
        </svg>
      </span>
    </button>
    <button id="brx-close" class="brx-icon-button brx-close" type="button" title="关闭弹幕层" aria-label="关闭弹幕层">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true">
        <path d="M18 6 6 18"></path>
        <path d="m6 6 12 12"></path>
      </svg>
    </button>
  </div>
</header>
`;

function injectOverlayChrome(): void {
  if (document.getElementById("brx-titlebar") || !document.body) return;

  const style = document.createElement("style");
  style.id = "brx-titlebar-style";
  style.textContent = TITLEBAR_STYLE;
  document.head.appendChild(style);

  const holder = document.createElement("div");
  holder.innerHTML = TITLEBAR_HTML.trim();
  const titlebar = holder.firstElementChild as HTMLElement | null;
  if (!titlebar) return;
  document.body.appendChild(titlebar);

  const pinButton = titlebar.querySelector<HTMLButtonElement>("#brx-pin");
  const hideButton = titlebar.querySelector<HTMLButtonElement>("#brx-hide");
  const closeButton = titlebar.querySelector<HTMLButtonElement>("#brx-close");
  if (!pinButton || !hideButton || !closeButton) return;

  const paintPin = (pinned: boolean): void => {
    pinButton.setAttribute("aria-pressed", String(pinned));
    pinButton.setAttribute("aria-label", pinned ? "取消置顶" : "置顶");
    pinButton.title = pinned ? "取消置顶" : "置顶";
  };

  const applyState = (state: OverlayChromeState): void => {
    const autoHide = Boolean(state.autoHide);
    const visible = Boolean(state.visible);
    const interactive = Boolean(state.interactive);
    titlebar.classList.toggle("brx-auto-hide", autoHide);
    titlebar.classList.toggle("brx-visible", visible);
    titlebar.classList.toggle("brx-interactive", interactive);
    titlebar.setAttribute("aria-hidden", visible ? "false" : "true");
    hideButton.setAttribute("aria-pressed", String(autoHide));
    hideButton.setAttribute("aria-label", autoHide ? "固定显示标题栏" : "隐藏标题栏");
    hideButton.title = autoHide ? "固定显示标题栏" : "隐藏标题栏";
  };

  ipcRenderer.on("overlay:chrome-state", (_event, next: unknown) => {
    applyState(next as OverlayChromeState);
  });
  ipcRenderer
    .invoke("overlay:get-chrome-state")
    .then((next: unknown) => applyState(next as OverlayChromeState))
    .catch(() => {});

  hideButton.addEventListener("click", () => {
    const currentlyAutoHide = titlebar.classList.contains("brx-auto-hide");
    ipcRenderer.send("overlay:set-auto-hide", !currentlyAutoHide);
  });

  pinButton.addEventListener("click", async () => {
    try {
      paintPin(Boolean(await ipcRenderer.invoke("overlay:toggle-pin")));
    } catch {
      // The window may be closing.
    }
  });
  closeButton.addEventListener("click", () => ipcRenderer.send("overlay:close"));
  ipcRenderer.on("overlay:pin-changed", (_event, pinned: unknown) => {
    paintPin(Boolean(pinned));
  });
  ipcRenderer
    .invoke("overlay:get-pin")
    .then((pinned: unknown) => paintPin(Boolean(pinned)))
    .catch(() => {});
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", injectOverlayChrome, { once: true });
} else {
  injectOverlayChrome();
}
