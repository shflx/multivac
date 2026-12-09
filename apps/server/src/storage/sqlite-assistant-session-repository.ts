import { noteCodecFor } from './note-record-codec.js';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { runInTransaction } from './sqlite-transaction.js';
import type { AssistantPageState, AssistantQuote, CoordinatorSessionBinding } from '@multivac/contracts';
import { AssistantQuoteSchema, DailyReferenceLabelsSchema } from '@multivac/contracts';
import { checkSchema as Check } from '../modules/validation.js';
import {
  AssistantPageStateRevisionConflictError,
  type AssistantPageStateRepository,
  type AssistantSessionBindingRepository,
} from '../modules/sessions/assistant-session.js';

interface BindingRow {
  assistant_id: string;
  harness: string;
  runtime_session_id: string;
  runtime_session_ref: string;
  updated_at: string;
  model_provider: string | null;
  model_id: string | null;
  model_protocol: string | null;
  model_endpoint: string | null;
  model_resolved_endpoint: string | null;
  model_profile_id: string | null;
  model_source: 'base' | 'controlled' | null;
  model_endpoint_mode: 'fixed' | 'pi-native-dynamic' | null;
}

interface PageStateRow {
  draft: string;
  agent_id: string | null;
  anchor_entry_id: string | null;
  anchor_offset_px: number;
  quote_json: string | null;
  daily_items_json: string | null;
  revision: number;
}

function bindingFromRow(row: BindingRow): CoordinatorSessionBinding {
  return {
    assistantSessionId: row.assistant_id,
    harness: row.harness,
    runtimeSessionId: row.runtime_session_id,
    runtimeSessionRef: row.runtime_session_ref,
    updatedAt: row.updated_at,
    ...(row.model_provider && row.model_id
      ? { modelProvider: row.model_provider, modelId: row.model_id }
      : {}),
    ...(row.model_protocol
      ? { modelProtocol: row.model_protocol as NonNullable<CoordinatorSessionBinding['modelProtocol']> }
      : {}),
    ...(row.model_protocol ? { modelEndpoint: row.model_endpoint } : {}),
    ...(row.model_resolved_endpoint || row.model_endpoint_mode === 'pi-native-dynamic'
      ? { modelResolvedEndpoint: row.model_resolved_endpoint } : {}),
    ...(row.model_profile_id ? { modelProfileId: row.model_profile_id } : {}),
    ...(row.model_source ? { modelSource: row.model_source } : {}),
    ...(row.model_endpoint_mode ? { modelEndpointMode: row.model_endpoint_mode } : {}),
  };
}

/** 损坏或不符合契约的引用数据不阻断草稿恢复。 */
function readJsonColumn(value: string | null): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function sameQuote(left: AssistantQuote | null, right: AssistantQuote | null): boolean {
  if (left === null || right === null) return left === right;
  if (left.sourceKind === 'book' || right.sourceKind === 'book') return left.sourceKind === 'book' && right.sourceKind === 'book' && left.text === right.text && JSON.stringify([left.sourceBook, left.sourceMessage ?? null, left.sourceNote ?? null]) === JSON.stringify([right.sourceBook, right.sourceMessage ?? null, right.sourceNote ?? null]);
  if (left.sourceKind === 'file' || right.sourceKind === 'file') return left.sourceKind === 'file' && right.sourceKind === 'file' &&
    (left.quoteKind ?? 'selection') === (right.quoteKind ?? 'selection') && left.text === right.text &&
    left.sourceSessionId === right.sourceSessionId && left.sourceTitle === right.sourceTitle &&
    left.sourceFile.root === right.sourceFile.root && left.sourceFile.path === right.sourceFile.path &&
    left.sourceFile.line === right.sourceFile.line && left.sourceFile.endLine === right.sourceFile.endLine && left.sourceFile.section === right.sourceFile.section;
  return left.sourceRuntimeSessionId === right.sourceRuntimeSessionId &&
    left.sourceRuntimeEntryId === right.sourceRuntimeEntryId &&
    left.sourceRole === right.sourceRole &&
    left.text === right.text &&
    left.sourceSessionId === right.sourceSessionId &&
    left.sourceTitle === right.sourceTitle;
}

function pageStateFromRow(row: PageStateRow | undefined): AssistantPageState {
  if (!row) {
    return { draft: '', anchorEntryId: null, anchorOffsetPx: 0, quote: null, revision: 0 };
  }
  const quote = readJsonColumn(row.quote_json);
  const dailyItems = readJsonColumn(row.daily_items_json);
  return {
    draft: row.draft,
    ...(Check(DailyReferenceLabelsSchema, dailyItems) ? { dailyItems } : {}),
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    anchorEntryId: row.anchor_entry_id,
    anchorOffsetPx: row.anchor_offset_px,
    quote: Check(AssistantQuoteSchema, quote) ? quote : null,
    revision: row.revision,
  };
}

/**
 * 会话与执行器会话的绑定、以及会话页面状态（草稿、阅读锚点、引用）的 SQLite 实现。
 * 表结构与迁移由 SqliteAssistantStore 维护。
 */
export class SqliteAssistantBindingRepository implements AssistantSessionBindingRepository {
  constructor(private readonly database: DatabaseSync) {}

  get(assistantSessionId: string): CoordinatorSessionBinding | undefined {
    const row = this.database.prepare(`
      SELECT assistant_id, harness, runtime_session_id, runtime_session_ref, updated_at,
             model_provider, model_id, model_protocol, model_endpoint,
             model_resolved_endpoint, model_profile_id, model_source, model_endpoint_mode
      FROM assistant_session_binding
      WHERE assistant_id = ?
    `).get(assistantSessionId) as unknown as BindingRow | undefined;
    return row ? bindingFromRow(row) : undefined;
  }

  insertIfAbsent(binding: CoordinatorSessionBinding): {
    binding: CoordinatorSessionBinding;
    inserted: boolean;
  } {
    const result = this.database.prepare(`
      INSERT OR IGNORE INTO assistant_session_binding (
        assistant_id, harness, runtime_session_id, runtime_session_ref, updated_at,
        model_provider, model_id, model_protocol, model_endpoint,
        model_resolved_endpoint, model_profile_id, model_source, model_endpoint_mode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      binding.assistantSessionId,
      binding.harness,
      binding.runtimeSessionId,
      binding.runtimeSessionRef,
      binding.updatedAt,
      binding.modelProvider ?? null,
      binding.modelId ?? null,
      binding.modelProtocol ?? null,
      binding.modelEndpoint ?? null,
      binding.modelResolvedEndpoint ?? null,
      binding.modelProfileId ?? null,
      binding.modelSource ?? null,
      binding.modelEndpointMode ?? null,
    );
    const winner = this.get(binding.assistantSessionId);
    if (!winner) {
      throw new Error('Multivac binding 写入后未能读取。');
    }
    return { binding: winner, inserted: result.changes === 1 };
  }
}

export class SqliteAssistantPageStateRepository implements AssistantPageStateRepository {
  constructor(private readonly database: DatabaseSync, private readonly now: () => string) {}

  get(assistantSessionId: string): AssistantPageState {
    const row = this.database.prepare(`
      SELECT draft, agent_id, anchor_entry_id, anchor_offset_px, quote_json, daily_items_json, revision
      FROM assistant_page_state
      WHERE assistant_id = ?
    `).get(assistantSessionId) as unknown as PageStateRow | undefined;
    const codec = noteCodecFor(this.database), owner = codec?.owner(assistantSessionId);
    if (owner && codec?.state(owner) && row) {
      row.draft = codec.decode<string>(owner, 'page-draft', assistantSessionId, row.draft);
      row.quote_json = row.quote_json ? JSON.stringify(codec.decode(owner, 'page-quote', assistantSessionId, row.quote_json)) : null;
    }
    return pageStateFromRow(row);
  }

  save(assistantSessionId: string, state: AssistantPageState): AssistantPageState {
    return runInTransaction(this.database, () => {
      const current = this.get(assistantSessionId);
      if (current.revision !== state.revision) {
        throw new AssistantPageStateRevisionConflictError(current);
      }
      if (
        current.draft === state.draft &&
        (current.agentId ?? null) === (state.agentId ?? null) &&
        current.anchorEntryId === state.anchorEntryId &&
        current.anchorOffsetPx === state.anchorOffsetPx &&
        JSON.stringify(current.dailyItems ?? null) === JSON.stringify(state.dailyItems ?? null) &&
        sameQuote(current.quote, state.quote)
      ) {
        return current;
      }

      const next: AssistantPageState = { ...state, revision: state.revision + 1 };
      const codec = noteCodecFor(this.database), owner = codec?.owner(assistantSessionId);
      const protectedState = owner && codec?.state(owner);
      const values: SQLInputValue[] = [
        assistantSessionId,
        protectedState ? codec!.encode(owner!, 'page-draft', assistantSessionId, next.draft) : next.draft,
        next.agentId ?? null,
        next.anchorEntryId,
        next.anchorOffsetPx,
        next.quote ? protectedState ? codec!.encode(owner!, 'page-quote', assistantSessionId, next.quote) : JSON.stringify(next.quote) : null,
        next.dailyItems ? JSON.stringify(next.dailyItems) : null,
        next.revision,
        this.now(),
      ];
      this.database.prepare(`
        INSERT INTO assistant_page_state (
          assistant_id, draft, agent_id, anchor_entry_id, anchor_offset_px, quote_json, daily_items_json, revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (assistant_id) DO UPDATE SET
          draft = excluded.draft,
          agent_id = excluded.agent_id,
          anchor_entry_id = excluded.anchor_entry_id,
          anchor_offset_px = excluded.anchor_offset_px,
          quote_json = excluded.quote_json,
          daily_items_json = excluded.daily_items_json,
          revision = excluded.revision,
          updated_at = excluded.updated_at
      `).run(...values);
      return next;
    });
  }
}
