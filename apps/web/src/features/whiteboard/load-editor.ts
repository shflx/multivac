export function loadEditor() {
  Object.assign(window, { EXCALIDRAW_ASSET_PATH: '/assets/whiteboard/' });
  return import('./board-editor.js');
}
