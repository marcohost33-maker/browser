// A minimal packaged application (E2E fixture, not shipped code): the page of
// fixtures/egress.html under a scheme of its own, in windows without a bridge.
//
// Nothing here blocks anything, on purpose. What stops the page has to be the box, or the
// headers in headers.json. The test drives it over descriptors 3 and 4 with the messages
// of Chromium's DevTools pipe: Page.open, Page.evaluate and Page.close.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, protocol } = require('electron');

const FILES = {
  '/': ['egress.html', 'text/html'],
  '/egress.js': ['egress.js', 'text/javascript'],
  '/egress-worker.js': ['egress-worker.js', 'text/javascript'],
};
const headers = JSON.parse(fs.readFileSync(path.join(__dirname, 'headers.json'), 'utf8'));
const windows = [];

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, allowServiceWorkers: true } },
]);

const methods = {
  'App.versions': () => process.versions,
  async 'Page.open'({ fragment }) {
    const window = new BrowserWindow({
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
    });
    await window.loadURL(`app://local/${fragment}`);
    return windows.push(window) - 1;
  },
  'Page.close': ({ page }) => windows[page].destroy(),
  'Page.evaluate': ({ page, expression }) => windows[page].webContents.executeJavaScript(expression, true),
};

app.whenReady().then(() => {
  protocol.handle('app', (request) => {
    const [name, type] = FILES[new URL(request.url).pathname] ?? [];
    if (!name) return new Response('not found', { status: 404 });
    return new Response(fs.readFileSync(path.join(__dirname, name)), { headers: { 'content-type': type, ...headers } });
  });

  const answer = (message) => fs.writeSync(4, `${JSON.stringify(message)}\0`);
  let received = '';
  fs.createReadStream(null, { fd: 3, encoding: 'utf8' }).on('data', (chunk) => {
    const texts = (received + chunk).split('\0');
    received = texts.pop();
    for (const { id, method, params } of texts.map((text) => JSON.parse(text))) {
      Promise.resolve().then(() => methods[method](params)).then(
        (result) => answer({ id, result: { value: result } }),
        (error) => answer({ id, error: { message: String(error) } }),
      );
    }
  });
});
