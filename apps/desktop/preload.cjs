const { contextBridge, ipcRenderer } = require('electron');

// 仅向页面暴露滚动结束信号，不传递 IPC 事件对象或通用通信能力。
contextBridge.exposeInMainWorld('onHistoryScrollEnd', listener => {
  const notify = () => listener();
  ipcRenderer.on('history-scroll-end', notify);
  return () => { ipcRenderer.off('history-scroll-end', notify); };
});
