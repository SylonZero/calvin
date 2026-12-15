// Preload bridge for the desktop shell. Runs sandboxed with contextIsolation:
// exposes only the voice-toggle event from the menu/shortcut to the page.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('codeplansDesktop', {
  isDesktop: true,
  onToggleVoice(callback) {
    const listener = () => callback()
    ipcRenderer.on('toggle-voice', listener)
    return () => ipcRenderer.removeListener('toggle-voice', listener)
  },
})
