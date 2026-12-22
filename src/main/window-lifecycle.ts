/** Whether the app quits when its main window is closed (main-window::REQ-001) */
export function quitsWithMainWindow(platform: NodeJS.Platform): boolean {
  return platform !== 'darwin'
}
