import { Type } from 'typebox';
import type { DailyItem } from './daily.js';

export const DAILY_REFERENCE_LIMIT = 10;
export const DailyReferenceIdSchema = Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' });
export const DailyReferenceIdsSchema = Type.Array(DailyReferenceIdSchema, { minItems: 1, maxItems: DAILY_REFERENCE_LIMIT, uniqueItems: true });

export const DailyReferenceLabelSchema = Type.Object({ id: DailyReferenceIdSchema, title: Type.String({ minLength: 1, maxLength: 200 }) }, { additionalProperties: false });
export type DailyReferenceLabel = Type.Static<typeof DailyReferenceLabelSchema>;
export const DailyReferenceLabelsSchema = Type.Array(DailyReferenceLabelSchema, { minItems: 1, maxItems: DAILY_REFERENCE_LIMIT });
export const DailyReferenceCandidatesSchema = Type.Object({ items: Type.Array(DailyReferenceLabelSchema) }, { additionalProperties: false });

export type DailyReferenceContextItem = DailyReferenceLabel & Pick<DailyItem, 'date' | 'time' | 'deadline' | 'important' | 'taskId'> & { quote: { text: string; truncated: boolean } | null };
