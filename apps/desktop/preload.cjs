const { contextBridge, ipcRenderer } = require('electron');

// 仅向页面暴露滚动阶段，不传递 IPC 事件对象或通用通信能力。
contextBridge.exposeInMainWorld('onHistoryScrollPhase', listener => {
  const notify = (_, phase) => listener(phase);
  ipcRenderer.on('history-scroll-phase', notify);
  return () => { ipcRenderer.off('history-scroll-phase', notify); };
});
