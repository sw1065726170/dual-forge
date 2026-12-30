const { contextBridge, ipcRenderer } = require('electron');

let theme = process.argv.includes('--dual-forge-theme=light') ? 'light' : 'dark';
const listeners = new Set();
ipcRenderer.on('dual-forge:theme', (_event, context) => {
  theme = context.theme;
  for (const cb of listeners) cb({ theme });
});

contextBridge.exposeInMainWorld('dualForgeDesktop', {
  callTool: (name, args) => ipcRenderer.invoke('dual-forge:tool', { name, args }),
  getHostContext: () => ({ theme }),
  onThemeChange(cb) {
    if (typeof cb !== 'function') throw new TypeError('需要主题回调函数');
    listeners.add(cb);
    return () => { listeners.delete(cb); };
  }
});
