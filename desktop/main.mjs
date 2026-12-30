import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, protocol, session } from 'electron';
import os from 'node:os';
import path from 'node:path';
import { createHandler, page, scheme } from './protocol.mjs';

process.env.PLUGIN_DATA ||= path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'dual-forge');

const title = 'AI 娘派遣所 · Dual Forge';
const theme = () => nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
let win, tools, stopping = false, stopped = false;

function trusted(event) {
  return !stopping && win && !win.isDestroyed() && event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame && event.senderFrame?.url === page;
}

async function start() {
  const { createTools } = await import('./tools.mjs');
  if (stopping) return;
  tools = createTools();
  app.setAppUserModelId('com.dualforge.desktop');
  Menu.setApplicationMenu(null);
  const root = import.meta.dirname;
  const resources = app.isPackaged ? process.resourcesPath : path.join(root, 'resources');
  protocol.handle(scheme, createHandler(path.join(root, 'dist', 'index.html'), path.join(resources, 'characters')));
  session.defaultSession.setPermissionRequestHandler((_web, _permission, respond) => respond(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  ipcMain.handle('dual-forge:tool', (event, payload) => {
    if (!trusted(event)) throw new Error('拒绝非主窗口调用');
    return tools.call(payload?.name, payload?.args);
  });

  win = new BrowserWindow({
    title, width: 1440, height: 920, minWidth: 960, minHeight: 680,
    backgroundColor: '#131126', autoHideMenuBar: true, show: false,
    icon: app.isPackaged ? path.join(resources, 'icon.ico') : path.join(root, 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(root, 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      additionalArguments: ['--dual-forge-theme=' + theme()]
    }
  });
  const web = win.webContents;
  web.setWindowOpenHandler(() => ({ action: 'deny' }));
  web.on('will-navigate', event => event.preventDefault());
  web.on('will-attach-webview', event => event.preventDefault());
  win.on('page-title-updated', event => event.preventDefault());
  function sendTheme() {
    if (!web.isDestroyed()) web.send('dual-forge:theme', { theme: theme() });
  }
  nativeTheme.on('updated', sendTheme);
  web.on('did-finish-load', sendTheme);
  win.once('closed', () => {
    nativeTheme.off('updated', sendTheme);
    win = null;
  });
  win.once('ready-to-show', () => win?.show());
  await win.loadURL(page);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  protocol.registerSchemesAsPrivileged([{
    scheme, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
  }]);
  app.on('second-instance', () => {
    if (!win || stopping) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (stopped || !tools) return;
    event.preventDefault();
    if (stopping) return;
    stopping = true;
    Promise.resolve().then(() => tools.shutdown()).catch(console.error).finally(() => {
      stopped = true;
      app.quit();
    });
  });
  app.whenReady().then(start).catch(error => {
    if (stopping) return;
    dialog.showErrorBox(title, '启动失败\n' + error.message);
    app.quit();
  });
}
