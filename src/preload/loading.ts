import { contextBridge, ipcRenderer } from "electron";

interface LaunchStatus {
  phase: string;
  text: string;
  detail?: string;
}

interface LaunchError {
  text: string;
  detail?: string;
}

interface LaunchSnapshot {
  status?: LaunchStatus;
  error?: LaunchError;
}

contextBridge.exposeInMainWorld("companion", {
  getState: (): Promise<LaunchSnapshot> => ipcRenderer.invoke("launch:get-state"),
  onStatus: (callback: (status: LaunchStatus) => void): (() => void) => {
    const listener = (_event: unknown, status: LaunchStatus): void => callback(status);
    ipcRenderer.on("launch:status", listener);
    return () => ipcRenderer.removeListener("launch:status", listener);
  },
  onError: (callback: (error: LaunchError) => void): (() => void) => {
    const listener = (_event: unknown, error: LaunchError): void => callback(error);
    ipcRenderer.on("launch:error", listener);
    return () => ipcRenderer.removeListener("launch:error", listener);
  },
  retry: (): void => ipcRenderer.send("launch:retry"),
  openLogs: (): void => ipcRenderer.send("launch:open-logs"),
  quit: (): void => ipcRenderer.send("launch:quit"),
});
