let activeForegroundCount = 0;

export function enterLanInterconnectForeground(): void {
  activeForegroundCount++;
}

export function leaveLanInterconnectForeground(): void {
  activeForegroundCount = Math.max(0, activeForegroundCount - 1);
}

/** Lightweight flag read by App.tsx without eagerly bundling lanBridge or shared/lan/merge. */
export function isLanInterconnectForegroundActive(): boolean {
  return activeForegroundCount > 0;
}
