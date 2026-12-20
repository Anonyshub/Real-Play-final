const { contextBridge } = require('electron');
contextBridge.exposeInMainWorld('RPDesktop', {
  version: '1.0.0',
  platform: process.platform,
});
