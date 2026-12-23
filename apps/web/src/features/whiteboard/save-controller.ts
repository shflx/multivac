import { newCommandId } from '../../data/command-id.js';
import { Rejected, Unconfirmed, whiteboardApi, type Content } from '../../data/whiteboard-api.js';
import { openStore, type Draft, type Pending, type View } from './draft-store.js';

type Head = Awaited<ReturnType<typeof whiteboardApi.read>>;
type Store = Awaited<ReturnType<typeof openStore>>;
export type Intent = { kind: 'clear' } | { kind: 'restore'; pointId: string } | ({ kind: 'replace' } & Content);
type Sync = { tag: 'clean' | 'dirty' | 'sending' }
  | { tag: 'unknown'; reason: string }
  | { tag: 'failed'; reason: string; message: string }
  | { tag: 'conflict'; latest: Head };

function syncReason(error: unknown) {
  if (error instanceof TypeError) return '网络连接失败';
  if (error instanceof DOMException && error.name === 'TimeoutError') return '同步超时';
  if (error instanceof Unconfirmed) {
    if (error.status >= 500) return '服务错误';
    if (error.status === 401 || error.status === 403) return '没有白板访问权限';
  }
  if (error instanceof Rejected) {
    switch (error.code) {
      case 'LOGIN_REQUIRED':
      case 'ACCESS_DENIED': return '没有白板访问权限';
      case 'SCOPE_CHANGED': return '白板数据根已切换';
      case 'INVALID_WHITEBOARD': return '白板格式或引用无效';
    }
  }
  return '未能同步';
}

export class SaveController {
  sync: Sync = { tag: 'clean' };
  localError = false;
  busy = false;
  notice = '';
  generation = 0;
  draft: Draft;
  view: View | undefined;
  changed = () => {};
  private stored = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private viewTimer: ReturnType<typeof setTimeout> | undefined;
  private deadline = 0;
  private flight: Promise<void> | null = null;
  private writes = Promise.resolve(true);

  constructor(readonly scope: string, head: Head, private store: Store, private api = whiteboardApi) {
    this.view = store.view;
    this.draft = store.draft ?? { ...head, edit: 0, pending: null };
    this.stored = this.draft.edit;
    if (store.draft) {
      this.sync = this.draft.pending ? { tag: 'unknown', reason: '未能同步' } : this.draft.revision === head.revision
        ? { tag: 'dirty' } : { tag: 'conflict', latest: head };
    }
  }

  get durable() { return !this.localError && this.stored === this.draft.edit; }
  get locked() { return this.busy || (!!this.draft.pending && this.draft.pending.request.kind !== 'save'); }

  private persist() {
    const draft = this.draft;
    const value = this.sync.tag === 'clean' ? null : draft;
    this.writes = this.writes.then(async () => {
      try {
        await this.store.persist(value);
        this.stored = draft.edit;
        this.localError = false;
      } catch { this.localError = true; }
      this.changed();
      return !this.localError;
    });
    return this.writes;
  }

  edit(content: Content) {
    if (this.locked) return;
    this.draft = { ...this.draft, ...content, edit: this.draft.edit + 1 };
    if (this.sync.tag === 'clean') this.sync = { tag: 'dirty' };
    void this.persist();
    if (this.sync.tag === 'dirty') {
      clearTimeout(this.timer);
      this.deadline ||= Date.now() + 5000;
      this.timer = setTimeout(() => void this.flush(), Math.min(1000, this.deadline - Date.now()));
    }
    this.changed();
  }

  viewport(view: View) {
    if (![view.scrollX, view.scrollY, view.zoom].every(Number.isFinite)) return;
    this.view = view;
    clearTimeout(this.viewTimer);
    this.viewTimer = setTimeout(() => this.flushView(), 300);
  }

  private flushView() {
    if (!this.viewTimer || !this.view) return;
    clearTimeout(this.viewTimer);
    this.viewTimer = undefined;
    void this.store.viewport(this.view).catch(() => {});
  }

  flush() {
    this.flushView();
    if (this.flight) return this.flight;
    if (this.sync.tag !== 'dirty') return Promise.resolve();
    this.flight = this.send().finally(() => { this.flight = null; });
    return this.flight;
  }

  private async send() {
    clearTimeout(this.timer);
    this.deadline = 0;
    do {
      const { edit, files, scene, revision } = this.draft;
      await this.commit({ edit, files, request: { kind: 'save', scene, expectedRevision: revision,
        scope: this.scope, commandId: newCommandId() } });
    } while (this.sync.tag === 'dirty' && !this.localError);
  }

  private async read() {
    const latest = await this.api.read();
    if (latest.scope !== this.scope) throw new Rejected('SCOPE_CHANGED', '白板数据根已切换，请刷新。');
    return latest;
  }

  private async commit(pending: Pending, check?: 'retry' | 'open') {
    const { request, files, edit } = pending;
    const reason = this.sync.tag === 'unknown' ? this.sync.reason : '未能同步';
    this.sync = { tag: 'sending' };
    this.draft = { ...this.draft, pending };
    this.changed();
    if (!await this.persist()) {
      this.sync = { tag: 'unknown', reason };
      this.changed();
      return;
    }
    let posting = false;
    try {
      let receipt = check ? await this.api.receipt(request.commandId) : null;
      if (check && !receipt) {
        const latest = await this.read();
        if (latest.revision !== request.expectedRevision) {
          receipt = await this.api.receipt(request.commandId);
          if (!receipt) {
            this.sync = { tag: 'conflict', latest };
            this.draft = { ...this.draft, pending: null };
            await this.persist();
            return;
          }
        } else if (check === 'open') {
          this.sync = { tag: 'unknown', reason };
          return;
        }
      }
      if (!receipt) {
        posting = true;
        receipt = await this.api.write(request, files);
        posting = false;
      }
      if (receipt.commandId !== request.commandId || receipt.revision !== request.expectedRevision + 1) throw new Error();
      if (request.kind !== 'save') this.apply(await this.read());
      else {
        this.draft = { ...this.draft, revision: receipt.revision, pending: null };
        this.sync = { tag: edit === this.draft.edit ? 'clean' : 'dirty' };
      }
    } catch (error) {
      if (error instanceof Rejected && posting) {
        this.draft = { ...this.draft, pending: null };
        this.sync = { tag: 'failed', reason: syncReason(error), message: error.message };
        if (request.kind !== 'save') {
          this.notice = error.message;
          if (request.expectedRevision === this.draft.revision) this.sync = { tag: 'clean' };
        }
        if (error.code === 'REVISION_CONFLICT' || request.expectedRevision !== this.draft.revision) await this.refresh();
      } else this.sync = { tag: 'unknown', reason: syncReason(error) };
    } finally { this.changed(); }
    await this.persist();
  }

  private apply(head: Head) {
    this.draft = { ...head, pending: null, edit: this.draft.edit };
    this.sync = { tag: 'clean' };
    this.generation++;
  }

  async refresh() {
    const before = this.draft;
    if (before.pending) {
      if (this.sync.tag === 'unknown' && !this.localError) await this.retry(true);
      return;
    }
    if (this.sync.tag === 'sending') return;
    try {
      const head = await this.read();
      if (before !== this.draft || head.revision <= before.revision) return;
      if (this.sync.tag === 'clean') this.apply(head);
      else this.sync = { tag: 'conflict', latest: head };
      this.changed();
    } catch { /* 无法确认新版本时保留本机内容，下一次提交仍校验版本。 */ }
  }

  async retry(open = false) {
    if (this.busy || this.flight) return;
    const { pending } = this.draft;
    if (pending) {
      this.flight = this.commit(pending, open ? 'open' : 'retry').finally(() => { this.flight = null; });
      await this.flight;
      if (!this.draft.pending) await this.refresh();
    } else if (this.sync.tag === 'failed') this.sync = { tag: 'dirty' };
    else if (this.localError) await this.persist();
    await this.flush();
  }

  async destructive(intent: Intent, reviewed?: Head) {
    if (this.locked) return;
    this.notice = '';
    this.busy = true;
    this.changed();
    try {
      await this.flush();
      if (reviewed ? this.sync.tag !== 'conflict' || this.sync.latest !== reviewed || intent.kind !== 'replace'
        : this.sync.tag !== 'clean') return;
      const expectedRevision = reviewed?.revision ?? this.draft.revision;
      const command = { scope: this.scope, expectedRevision, commandId: newCommandId() };
      await this.commit({ edit: this.draft.edit, files: intent.kind === 'replace' ? intent.files : {},
        request: intent.kind === 'replace' ? { ...command, kind: 'replace', scene: intent.scene } : { ...command, ...intent } });
    } finally { this.busy = false; this.changed(); }
  }

  async adopt(head: Head) {
    if (this.sync.tag !== 'conflict' || this.sync.latest !== head || this.locked) return;
    this.apply(head);
    await this.persist();
  }
}

export async function openBoard() {
  const head = await whiteboardApi.read();
  const board = new SaveController(head.scope, head, await openStore(head.scope));
  await board.retry(true);
  return board;
}
