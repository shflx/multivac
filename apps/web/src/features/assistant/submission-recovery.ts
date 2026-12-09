import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { ASSISTANT_DRAFT_MAX_UTF8_BYTES, AgentIdSchema, DailyReferenceLabelsSchema, AssistantExecutorSchema, AssistantContextRefSchema, AssistantQuoteSchema, BookReferenceSchema, ReadingMessageSourceSchema, withRuntimeIdentityKeys } from '@multivac/contracts';

/** 阅读选区沿用阅读引用长度限制，不借用 Multivac 的 4 KiB 引用槽。 */
export const ReadingDraftQuoteSchema = Type.Object({ reference: BookReferenceSchema, sourceMessage: Type.Optional(ReadingMessageSourceSchema) }, { additionalProperties: false });
export type ReadingDraftQuote = Type.Static<typeof ReadingDraftQuoteSchema>;
export function readReadingDraftQuote(key: string, storage: Pick<Storage, 'getItem'> = localStorage): ReadingDraftQuote | null {
  try { const value = withRuntimeIdentityKeys(JSON.parse(storage.getItem(key) ?? 'null')); return Check(ReadingDraftQuoteSchema, value) ? value : null; }
  catch { return null; }
}
export function writeReadingDraftQuote(key: string, quote: ReadingDraftQuote | null, storage: Pick<Storage, 'setItem' | 'removeItem'> = localStorage): void {
  if (quote) storage.setItem(key, JSON.stringify(quote)); else storage.removeItem(key);
}

/** 已明确拒绝的发送快照；恢复或重试不能借用输入区里的下一条草稿。 */
const FailedSubmissionSchema = Type.Object({
  commandId: Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' }),
  text: Type.String({ maxLength: ASSISTANT_DRAFT_MAX_UTF8_BYTES }),
  agentId: Type.Optional(AgentIdSchema),
  executor: Type.Optional(AssistantExecutorSchema),
  omitQuote: Type.Optional(Type.Boolean()),
  attachmentDraftId: Type.Optional(Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' })),
  imageIds: Type.Optional(Type.Array(Type.String({ pattern: '^[a-f0-9]{64}$' }), { maxItems: 4 })),
  createdAt: Type.String(),
  quote: Type.Union([AssistantQuoteSchema, Type.Null()]),
  readingQuote: Type.Union([ReadingDraftQuoteSchema, Type.Null()]),
  dailyItems: Type.Optional(DailyReferenceLabelsSchema),
  contextRefs: Type.Array(AssistantContextRefSchema, { maxItems: 1 }),
  restoredDraftVersion: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  error: Type.String(),
}, { additionalProperties: false });
export type FailedSubmission = Type.Static<typeof FailedSubmissionSchema>;
const FailedSubmissionsSchema = Type.Array(FailedSubmissionSchema);

export function readFailedSubmissions(key: string, storage: Pick<Storage, 'getItem'> = sessionStorage): FailedSubmission[] {
  try {
    // 身份字段中性化之前写入的记录沿用旧字段名，校验前换成现名。
    const value = withRuntimeIdentityKeys(JSON.parse(storage.getItem(key) ?? '[]'));
    return Check(FailedSubmissionsSchema, value) ? value : [];
  } catch { return []; }
}
export function writeFailedSubmissions(key: string, submissions: readonly FailedSubmission[], storage: Pick<Storage, 'setItem' | 'removeItem'> = sessionStorage): void {
  if (submissions.length) storage.setItem(key, JSON.stringify(submissions));
  else storage.removeItem(key);
}
