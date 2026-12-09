import { Type } from 'typebox';
import type { DailyItem } from './daily.js';
import { DailyTitleSchema } from './daily-title.js';

export const DAILY_REFERENCE_LIMIT = 10;
export const DailyReferenceIdSchema = Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' });
export const DailyReferenceIdsSchema = Type.Array(DailyReferenceIdSchema, { minItems: 1, maxItems: DAILY_REFERENCE_LIMIT, uniqueItems: true });

export const DailyReferenceLabelSchema = Type.Object({ id: DailyReferenceIdSchema, title: DailyTitleSchema }, { additionalProperties: false });
export type DailyReferenceLabel = Type.Static<typeof DailyReferenceLabelSchema>;
export const DailyReferenceLabelsSchema = Type.Refine(
  Type.Array(DailyReferenceLabelSchema, { minItems: 1, maxItems: DAILY_REFERENCE_LIMIT }),
  items => new Set(items.map(item => item.id)).size === items.length,
);
export const DailyReferenceCandidatesSchema = Type.Object({ items: Type.Array(DailyReferenceLabelSchema) }, { additionalProperties: false });

export type DailyReferenceContextItem = DailyReferenceLabel & Pick<DailyItem, 'date' | 'time' | 'deadline' | 'important' | 'taskId'> & { quote: { text: string; truncated: boolean } | null };
