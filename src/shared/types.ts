export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const OVERLAY_TITLEBAR_HEIGHT = 42;

export interface OverlayChromeState {
  autoHide: boolean;
  visible: boolean;
  interactive: boolean;
}

export interface SpeedtestResult {
  ip: string;
  latencyMs: number;
  downloadMbps: number;
  colo: string;
  testedAt: string;
  tool: string;
}

export interface CompanionSettings {
  mainBounds?: Bounds;
  overlayBounds?: Bounds;
  overlayPinned?: boolean;
}

export interface LaunchOptions {
  exeDir: string;
  dataDir: string;
  rechatBin: string;
  code?: string;
}

export type LaunchPhase =
  | "config"
  | "proxy"
  | "rechat"
  | "speedtest"
  | "window"
  | "error";

export interface LaunchStatus {
  phase: LaunchPhase;
  text: string;
  detail?: string;
}
