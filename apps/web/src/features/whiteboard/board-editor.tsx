import { useEffect, useRef, useState } from 'react';
import { Excalidraw, MainMenu, WelcomeScreen, CaptureUpdateAction } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI, ExcalidrawProps, NormalizedZoomValue } from '@excalidraw/excalidraw/types';
import { Download, HelpCircle, History, Image, Info, Trash2, Upload } from 'lucide-react';
import { shellShortcut } from '../../app/shell-shortcuts.js';
import { digest, type Content } from '../../data/whiteboard-api.js';
import type { SaveController } from './save-controller.js';
import { binary, decode, importFile, restore } from './interchange.js';
import { project, remap } from './scene-codec.js';
import { currentFrame, spatialOrder, type Frame } from './frame-index.js';
import { FrameMenu } from './frame-menu.js';
import { SaveStatus } from './save-status.js';
import { Dialogs, type Dialog } from './dialogs.js';
import '@excalidraw/excalidraw/index.css';
import './whiteboard.css';

// Excalidraw 将常驻的颜色、字体工具栏也标为模态；真正的弹层仍优先。
const modalSelector = '[aria-modal="true"]:not(.wb-page .color-picker-container, .wb-page .FontPicker__container)';
const dark = matchMedia('(prefers-color-scheme: dark)');
const privacy = 'whiteboard-privacy:';
async function initial(board: SaveController) {
  const { draft, view } = board;
  return {
    elements: restore(draft.scene), files: await binary(draft), scrollToContent: !view && !!draft.scene.elements.length,
    appState: { viewBackgroundColor: draft.scene.background, ...(view && { scrollX: view.scrollX, scrollY: view.scrollY,
      zoom: { value: Math.max(0.1, Math.min(30, view.zoom)) as NormalizedZoomValue } }) },
  };
}

export default function BoardEditor({ board, onShortcut }: {
  board: SaveController;
  onShortcut: (shortcut: 'panel-switcher' | 'quick-switcher') => boolean;
}) {
  const [data, setData] = useState<Awaited<ReturnType<typeof initial>>>();
  const [error, setError] = useState('');
  const [dialog, show] = useState<Dialog | null>(() => localStorage.getItem(privacy + board.scope) ? null : 'privacy');
  const [incoming, setIncoming] = useState<Content>();
  const [theme, setTheme] = useState<'dark' | 'light'>(dark.matches ? 'dark' : 'light');
  const [frames, setFrames] = useState<Frame[]>([]);
  const [current, setCurrent] = useState<Frame>();
  const api = useRef<ExcalidrawImperativeAPI | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const signature = useRef('');
  const frameKey = useRef('');
  const sequence = useRef(0);
  const images = useRef(new Map(Object.entries(board.draft.files).map(([id, blob]) => [id, { id, blob }])));
  useEffect(() => {
    initial(board).then(setData, e => setError(String(e)));
    const update = () => setTheme(dark.matches ? 'dark' : 'light');
    dark.addEventListener('change', update);
    return () => {
      sequence.current++;
      dark.removeEventListener('change', update);
    };
  }, [board]);

  const change: NonNullable<ExcalidrawProps['onChange']> = (elements, state, files) => {
    if (state.isLoading || !state.width || board.locked) return;
    const visible = elements.filter(e => !e.isDeleted);
    const next = JSON.stringify([state.viewBackgroundColor, visible.map(e => [e.id, e.version, e.versionNonce, e.type === 'image' && e.fileId])]);
    let list = frames;
    if (next !== signature.current) {
      const items = visible.flatMap(e => e.type === 'frame' ? [{ type: e.type, id: e.id, name: e.name, x: e.x, y: e.y, width: e.width, height: e.height, angle: e.angle }] : []);
      const key = JSON.stringify(items);
      if (key !== frameKey.current) {
        frameKey.current = key;
        list = spatialOrder(items);
        setFrames(list);
      }
      const first = !signature.current;
      signature.current = next;
      const seq = ++sequence.current;
      if (!first) {
        const snapshot = structuredClone(visible);
        const capture = async () => {
          const blobs: Content['files'] = {};
          for (const e of snapshot) {
            if (e.type !== 'image') continue;
            if (!e.fileId || !files[e.fileId]) throw Error('图片尚未就绪。');
            const file = images.current.get(e.fileId) ?? await decode(files[e.fileId]!.dataURL);
            images.current.set(e.fileId, file);
            blobs[file.id] = file.blob;
            Object.assign(e, { fileId: file.id });
          }
          if (seq !== sequence.current) return;
          const scene = project(snapshot, state.viewBackgroundColor);
          setError('');
          if (JSON.stringify(scene) !== JSON.stringify(board.draft.scene)) board.edit({ scene, files: blobs });
        };
        void capture().catch(reason => { if (seq === sequence.current) setError(String(reason)); });
      }
    }
    setCurrent(currentFrame(list, state));
  };
  function go(id?: string) {
    const editor = api.current;
    const target = editor?.getSceneElements().find(e => e.id === id);
    if (!id || target) editor?.scrollToContent(target, { fitToContent: true, animate: !matchMedia('(prefers-reduced-motion: reduce)').matches, duration: 360 });
  }
  async function append(content: Content) {
    const editor = api.current;
    if (!editor || board.locked) return;
    const files = await binary(content);
    const { width, height, scrollX, scrollY, zoom } = editor.getAppState();
    const elements = remap(content.scene.elements, { x: width / 2 / zoom.value - scrollX, y: height / 2 / zoom.value - scrollY });
    editor.addFiles(Object.values(files));
    editor.updateScene({ elements: [...editor.getSceneElements(), ...restore({ ...content.scene, elements })], captureUpdate: CaptureUpdateAction.IMMEDIATELY });
  }
  function load(file?: File) {
    if (!file) return;
    importFile(file).then(value => { setIncoming(value); show('import'); }, reason => setError(String(reason)));
  }
  const actions = <div className="wb-topright">
    <SaveStatus board={board} review={() => show('conflict')}/>
    <FrameMenu frames={frames} current={current} go={go}/>
  </div>;
  return <div className="wb-page" onPasteCapture={event => {
    const data = event.clipboardData;
    if (event.target instanceof HTMLElement && event.target.closest('input,textarea,[contenteditable]')) return;
    const file = data.files[0];
    if ((file && !/^image\/(png|jpeg|webp|gif)$/.test(file.type)) || data.types.includes('text/html') || /<svg/i.test(data.getData('text/plain'))) {
      event.preventDefault(); event.stopPropagation();
      if (file?.name.endsWith('.excalidraw')) load(file);
      else setError('请粘贴纯文本或通过菜单导入本地文件。');
    }
  }} onDropCapture={event => {
    event.preventDefault(); event.stopPropagation(); load(event.dataTransfer.files[0]);
  }} onKeyDownCapture={event => {
    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
    const shortcut = shellShortcut(event);
    if (shortcut === 'quick-switcher' || shortcut === 'panel-switcher') {
      if (!document.querySelector(modalSelector) && onShortcut(shortcut)) {
        event.preventDefault(); event.stopPropagation();
        return;
      }
    }
    if (event.target instanceof HTMLElement && event.target.closest('dialog,input,textarea,[contenteditable]')) return;
    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && ['k', 'o', 's', 'e', 'p', '/'].includes(key) || key === '?') {
      event.preventDefault(); event.stopPropagation();
      if (key === 'o') input.current?.click();
      if (key === 's') show('export');
      if (key === 'e') show('image');
      if (key === '?') show('help');
    }
  }}>
    <input ref={input} hidden type="file" accept=".excalidraw" onChange={event => { load(event.target.files?.[0]); event.target.value = ''; }}/>
    {data && <Excalidraw langCode="zh-CN" initialData={data} theme={theme} aiEnabled={false} handleKeyboardGlobally={false}
      viewModeEnabled={board.locked} excalidrawAPI={value => { api.current = value; }} onChange={change}
      onScrollChange={(scrollX, scrollY, zoom) => board.viewport({ scrollX, scrollY, zoom: zoom.value })}
      UIOptions={{ canvasActions: { clearCanvas: false, export: false, saveAsImage: false, loadScene: false, saveToActiveFile: false, toggleTheme: false } }}
      validateEmbeddable={false} onLinkOpen={(_, event) => event.preventDefault()}
      generateIdForFile={file => { if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) throw Error('仅支持静态位图。'); return digest(file); }}
      onPaste={(paste, event) => {
        if (event?.clipboardData?.files.length || paste.files || paste.elements?.some(e => e.link || e.type === 'embeddable' || e.type === 'iframe')) return false;
        return !paste.text || !/(https?:|data:|<svg|excalidraw)/i.test(paste.text);
      }} renderTopRightUI={() => actions}>
      <MainMenu>
        <MainMenu.Item icon={<Upload/>} onSelect={() => input.current?.click()}>导入到白板…</MainMenu.Item>
        <MainMenu.Item icon={<Download/>} onSelect={() => show('export')}>保存到…</MainMenu.Item>
        <MainMenu.Item icon={<Image/>} onSelect={() => show('image')}>导出图片…</MainMenu.Item>
        <MainMenu.Separator/>
        <MainMenu.Item icon={<History/>} onSelect={() => show('restore')}>恢复点…</MainMenu.Item>
        <MainMenu.Item icon={<Trash2/>} onSelect={() => show('clear')}>清空白板…</MainMenu.Item>
        <MainMenu.Separator/>
        <MainMenu.DefaultItems.SearchMenu/>
        <MainMenu.Item icon={<HelpCircle/>} onSelect={() => show('help')}>帮助</MainMenu.Item>
        <MainMenu.Item icon={<Info/>} onSelect={() => show('privacy')}>未加密说明</MainMenu.Item>
        <MainMenu.DefaultItems.ChangeCanvasBackground/>
      </MainMenu>
      <WelcomeScreen>
        <WelcomeScreen.Hints.MenuHint>导入、导出与恢复点</WelcomeScreen.Hints.MenuHint>
        <WelcomeScreen.Hints.ToolbarHint>选一个工具，开始整理思路</WelcomeScreen.Hints.ToolbarHint>
        <WelcomeScreen.Center><WelcomeScreen.Center.Heading>这是你的白板，内容会自动保存。<br/>用画框（F）圈出一块区域，就能在导航里找到它。</WelcomeScreen.Center.Heading></WelcomeScreen.Center>
      </WelcomeScreen>
    </Excalidraw>}
    {(error || board.notice) && <button className="wb-error" role="alert" onClick={() => { setError(''); board.notice = ''; board.changed(); }}>{error || board.notice} ×</button>}
    {dialog && <Dialogs key={dialog === 'conflict' && board.sync.tag === 'conflict' ? board.sync.latest.revision : dialog} kind={dialog} incoming={incoming} board={board} append={append}
      selected={Object.keys(api.current?.getAppState().selectedElementIds ?? {})} close={() => {
        if (dialog === 'privacy') localStorage.setItem(privacy + board.scope, '1');
        show(null); setIncoming(undefined);
      }}/>}
  </div>;
}
