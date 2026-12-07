import type { UsageDays, UsageStatistics } from '@multivac/contracts';
import type { ModelUsageService } from './model-usage-service.js';
import { aggregateUsage, shiftUsageDate, usageCalendar } from '../modules/usage/aggregate-usage.js';

interface CachedStatistics {
  key: string;
  maxIncludedTimestamp: number;
  minExcludedTimestamp: number;
  value: UsageStatistics;
}

export class UsageStatisticsService {
  private readonly cache = new Map<string, CachedStatistics>();

  constructor(private readonly usage: ModelUsageService, private readonly sessionTitle: (id: string) => string | undefined,
    private readonly now = () => new Date().toISOString()) {}

  query(days: UsageDays, timeZone: string): UsageStatistics {
    const generatedAt = this.now();
    const at = Date.parse(generatedAt);
    const calendar = usageCalendar(timeZone);
    const today = calendar.dateKey(at);
    const warning = this.usage.warning;
    const repo = this.usage.repository as ModelUsageService['repository'] & { readVersion?: () => string };
    const version = repo.readVersion?.();

    if (version !== undefined) {
      const cacheKey = `${version}|${days}|${timeZone}|${today}|${warning ?? ''}`;
      const cached = this.cache.get(cacheKey);
      if (cached && at >= cached.maxIncludedTimestamp && at < cached.minExcludedTimestamp) {
        return { ...cached.value, generatedAt };
      }
      const from = new Date(calendar.midnight(shiftUsageDate(today, 1 - days * 2))).toISOString();
      const allRecords = repo.records();
      // 记录最大已纳入时间戳与最小未来时间戳，保证时钟前移或回拨越过边界时立刻重算。
      let maxIncludedTimestamp = -Infinity;
      let minExcludedTimestamp = Infinity;
      const inRange: typeof allRecords = [];
      for (const record of allRecords) {
        if (record.startedAt < from) continue;
        const ts = Date.parse(record.startedAt);
        if (record.startedAt <= generatedAt) {
          inRange.push(record);
          if (Number.isFinite(ts) && ts > maxIncludedTimestamp) maxIncludedTimestamp = ts;
        } else if (Number.isFinite(ts) && ts < minExcludedTimestamp) {
          minExcludedTimestamp = ts;
        }
      }
      const result = aggregateUsage(inRange, { days, timeZone, now: generatedAt,
        collectionStartedAt: repo.collectionStartedAt(), collectionReliable: warning === null,
        warnings: warning ? [warning] : [], sessionTitle: this.sessionTitle });
      if (this.cache.size >= 16) this.cache.clear();
      this.cache.set(cacheKey, { key: cacheKey, maxIncludedTimestamp, minExcludedTimestamp, value: result });
      return result;
    }

    const from = new Date(calendar.midnight(shiftUsageDate(today, 1 - days * 2))).toISOString();
    return aggregateUsage(repo.records(from, generatedAt), { days, timeZone, now: generatedAt,
      collectionStartedAt: repo.collectionStartedAt(), collectionReliable: warning === null,
      warnings: warning ? [warning] : [], sessionTitle: this.sessionTitle });
  }
}
