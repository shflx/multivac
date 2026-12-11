import type { DailyReferenceLabel } from '@multivac/contracts';

export function dailyMatches(items: readonly DailyReferenceLabel[], selected: readonly DailyReferenceLabel[], query: string) {
  const filter = query.trim().toLocaleLowerCase();
  return items.filter(item => !selected.some(label => label.id === item.id) && item.title.toLocaleLowerCase().includes(filter));
}
