// The page's only door to the window: title bar controls and window state.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('wxerDesktop', {
  platform: process.platform,
  minimize: () => ipcRenderer.send('win:minimize'),
  toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
  toggleFullscreen: () => ipcRenderer.send('win:fullscreen'),
  startStats: () => ipcRenderer.send('stats:start'),
  stopStats: () => ipcRenderer.send('stats:stop'),
  stats: () => ipcRenderer.invoke('stats:read'),
  close: () => ipcRenderer.send('win:close'),
  getState: () => ipcRenderer.invoke('win:state'),
  onState: (fn) => {
    const h = (_e, s) => fn(s);
    ipcRenderer.on('win:state', h);
    return () => ipcRenderer.off('win:state', h);
  },
});
