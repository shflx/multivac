import { Type } from 'typebox';

export const DailyTitleSchema = Type.String({ minLength: 1, maxLength: 200 });
