import localforage from 'localforage';
import { uuidv4 } from '../../../utils/commons';
import {
  STORE_NAME,
  type DashboardState,
  type LogFilter,
  type SortField,
  type SortOrder,
  type TimeRange,
  type UsageCaptureEntry,
  type UsageChartPoint,
  type UsageLogEntry,
  type UsageStats,
} from './types';

type CaptureMeta = Pick<UsageCaptureEntry, 'generationId' | 'chatFile' | 'messageIndex' | 'timestamp' | 'sizeBytes'>;

export class UsageStorage {
  private logsStore: LocalForage;
  private stateStore: LocalForage;
  private capturesStore: LocalForage;

  constructor() {
    this.logsStore = localforage.createInstance({
      name: STORE_NAME,
      storeName: 'logs',
      description: 'LLM Usage Logs',
    });

    this.stateStore = localforage.createInstance({
      name: STORE_NAME,
      storeName: 'state',
      description: 'Usage Tracker UI State',
    });

    this.capturesStore = localforage.createInstance({
      name: STORE_NAME,
      storeName: 'captures',
      description: 'Full LLM Request and Response Captures',
    });
  }

  // --- State Management ---

  async saveState(state: DashboardState): Promise<void> {
    // We store the whole state object under a single key for simplicity
    await this.stateStore.setItem('dashboardState', state);
  }

  async getState(): Promise<DashboardState | null> {
    return await this.stateStore.getItem<DashboardState>('dashboardState');
  }

  // --- Full Request/Response Capture Management ---

  /**
   * What lookups need from each capture, by store key. Captures hold whole request and response payloads,
   * so the store is read once per session to build this, and lookups never scan or deserialize it again.
   */
  private captureIndex: Promise<Map<string, CaptureMeta>> | null = null;

  private getCaptureIndex(): Promise<Map<string, CaptureMeta>> {
    this.captureIndex ??= (async () => {
      const index = new Map<string, CaptureMeta>();
      await this.capturesStore.iterate<UsageCaptureEntry, void>((entry, key) => {
        index.set(key, this.captureMeta(entry));
      });
      return index;
    })();
    return this.captureIndex;
  }

  private captureMeta(entry: UsageCaptureEntry): CaptureMeta {
    return {
      generationId: entry.generationId,
      chatFile: entry.chatFile,
      messageIndex: entry.messageIndex,
      timestamp: entry.timestamp,
      sizeBytes: entry.sizeBytes || this.estimateSize(entry),
    };
  }

  private async putCapture(key: string, entry: UsageCaptureEntry): Promise<void> {
    const index = await this.getCaptureIndex();
    await this.capturesStore.setItem(key, entry);
    index.set(key, this.captureMeta(entry));
  }

  private async removeCaptures(keys: string[]): Promise<void> {
    const index = await this.getCaptureIndex();
    await Promise.all(keys.map((key) => this.capturesStore.removeItem(key)));
    for (const key of keys) index.delete(key);
  }

  /** Loads the captures whose index entries match, sorted by the given order. */
  private async loadCaptures(
    match: (meta: CaptureMeta) => boolean,
    order: (a: CaptureMeta, b: CaptureMeta) => number,
  ): Promise<UsageCaptureEntry[]> {
    const index = await this.getCaptureIndex();
    const keys = [...index].filter(([, meta]) => match(meta)).sort(([, a], [, b]) => order(a, b));
    const entries = await Promise.all(keys.map(([key]) => this.capturesStore.getItem<UsageCaptureEntry>(key)));
    return entries.filter((entry): entry is UsageCaptureEntry => entry !== null);
  }

  private captureKey(entry: Pick<UsageCaptureEntry, 'timestamp' | 'id'>): string {
    return `${entry.timestamp}_${entry.id}`;
  }

  private estimateSize(value: unknown): number {
    return new Blob([JSON.stringify(value)]).size;
  }

  private async enforceCaptureLimit(limitBytes: number): Promise<void> {
    if (limitBytes <= 0) {
      await this.clearCaptures();
      return;
    }

    const index = await this.getCaptureIndex();
    let totalSize = 0;
    for (const meta of index.values()) totalSize += meta.sizeBytes;
    if (totalSize <= limitBytes) return;

    const oldestFirst = [...index].sort(([, a], [, b]) => a.timestamp - b.timestamp);
    const keysToRemove: string[] = [];
    for (const [key, meta] of oldestFirst) {
      if (totalSize <= limitBytes) break;
      keysToRemove.push(key);
      totalSize -= meta.sizeBytes;
    }
    await this.removeCaptures(keysToRemove);
  }

  async addCapture(
    entry: Omit<UsageCaptureEntry, 'id' | 'timestamp' | 'status' | 'sizeBytes'>,
    limitBytes: number,
  ): Promise<UsageCaptureEntry> {
    const capture: UsageCaptureEntry = {
      ...entry,
      id: uuidv4(),
      timestamp: Date.now(),
      status: 'pending',
      sizeBytes: 0,
    };
    capture.sizeBytes = this.estimateSize(capture);
    await this.putCapture(this.captureKey(capture), capture);
    await this.enforceCaptureLimit(limitBytes);
    return capture;
  }

  async updateCapture(
    generationId: string,
    updates: Partial<Pick<UsageCaptureEntry, 'response' | 'responseText' | 'status'>>,
    limitBytes: number,
  ): Promise<UsageCaptureEntry | null> {
    const index = await this.getCaptureIndex();
    // The last match wins, as the full scan this replaces did.
    const key = [...index].findLast(([, meta]) => meta.generationId === generationId)?.[0];
    if (!key) return null;
    const existing = await this.capturesStore.getItem<UsageCaptureEntry>(key);
    if (!existing) return null;

    const entry: UsageCaptureEntry = {
      ...existing,
      ...updates,
    };
    entry.sizeBytes = this.estimateSize(entry);
    await this.putCapture(key, entry);
    await this.enforceCaptureLimit(limitBytes);
    return entry;
  }

  async getCaptures(page = 1, pageSize = 20): Promise<{ items: UsageCaptureEntry[]; total: number }> {
    const index = await this.getCaptureIndex();
    const newestFirst = [...index].sort(([, a], [, b]) => b.timestamp - a.timestamp);
    const startIdx = (page - 1) * pageSize;
    const pageKeys = newestFirst.slice(startIdx, startIdx + pageSize).map(([key]) => key);
    const items = await Promise.all(pageKeys.map((key) => this.capturesStore.getItem<UsageCaptureEntry>(key)));
    return { items: items.filter((item): item is UsageCaptureEntry => item !== null), total: index.size };
  }

  private matchesMessage(meta: CaptureMeta, chatFile: string | undefined, messageIndex: number): boolean {
    return meta.messageIndex === messageIndex && (!chatFile || meta.chatFile === chatFile);
  }

  async hasCapturesForMessage(chatFile: string | undefined, messageIndex: number): Promise<boolean> {
    const index = await this.getCaptureIndex();
    for (const meta of index.values()) {
      if (this.matchesMessage(meta, chatFile, messageIndex)) return true;
    }
    return false;
  }

  async getCapturesForMessage(chatFile: string | undefined, messageIndex: number): Promise<UsageCaptureEntry[]> {
    return this.loadCaptures(
      (meta) => this.matchesMessage(meta, chatFile, messageIndex),
      (a, b) => b.timestamp - a.timestamp,
    );
  }

  async getCapturesForChat(chatFile: string): Promise<UsageCaptureEntry[]> {
    const entries = await this.loadCaptures(
      (meta) => meta.chatFile === chatFile,
      (a, b) => a.timestamp - b.timestamp,
    );
    return entries.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
  }

  async deleteCapturesForChat(chatFile: string | undefined): Promise<void> {
    const index = await this.getCaptureIndex();
    const keys = [...index]
      .filter(([, meta]) => (chatFile ? meta.chatFile === chatFile : !meta.chatFile))
      .map(([key]) => key);
    await this.removeCaptures(keys);
  }

  async handleDeletedMessages(chatFile: string | undefined, deletedIndices: number[]): Promise<void> {
    const uniqueDeletedIndices = [...new Set(deletedIndices)].sort((a, b) => a - b);
    if (uniqueDeletedIndices.length === 0) return;

    const firstDeletedIndex = uniqueDeletedIndices[0];
    const index = await this.getCaptureIndex();
    const keysToRemove = [...index]
      .filter(([, meta]) => {
        if (chatFile ? meta.chatFile !== chatFile : meta.chatFile) return false;
        return meta.messageIndex !== undefined && meta.messageIndex >= firstDeletedIndex;
      })
      .map(([key]) => key);
    await this.removeCaptures(keysToRemove);
  }

  async clearCaptures(): Promise<void> {
    const index = await this.getCaptureIndex();
    await this.capturesStore.clear();
    index.clear();
  }

  // --- Logs Management ---

  async addLog(entry: Omit<UsageLogEntry, 'id' | 'totalTokens'>): Promise<UsageLogEntry> {
    const fullEntry: UsageLogEntry = {
      ...entry,
      id: uuidv4(),
      totalTokens: entry.inputTokens + entry.outputTokens,
    };
    // Key = `${timestamp}_${id}` for time-based ordering/filtering potential
    const key = `${fullEntry.timestamp}_${fullEntry.id}`;
    await this.logsStore.setItem(key, fullEntry);
    return fullEntry;
  }

  private getStartTime(range: TimeRange): number {
    const now = Date.now();
    switch (range) {
      case '5m':
        return now - 5 * 60 * 1000;
      case '15m':
        return now - 15 * 60 * 1000;
      case '1h':
        return now - 60 * 60 * 1000;
      case '4h':
        return now - 4 * 60 * 60 * 1000;
      case '12h':
        return now - 12 * 60 * 60 * 1000;
      case '24h':
        return now - 24 * 60 * 60 * 1000;
      case '7d':
        return now - 7 * 24 * 60 * 60 * 1000;
      case '30d':
        return now - 30 * 24 * 60 * 60 * 1000;
      case '90d':
        return now - 90 * 24 * 60 * 60 * 1000;
      case 'all':
        return 0;
      default:
        return 0;
    }
  }

  private isMatch(value: UsageLogEntry, filter?: LogFilter): boolean {
    if (!filter) return true;

    if (filter.models?.length) {
      if (!filter.models.includes(value.model)) return false;
    }

    if (filter.sources?.length) {
      if (!filter.sources.includes(value.source)) return false;
    }

    if (filter.search) {
      const lower = filter.search.toLowerCase();
      const contextMatch = value.context?.toLowerCase().includes(lower);
      const modelMatch = value.model.toLowerCase().includes(lower);
      if (!contextMatch && !modelMatch) return false;
    }

    return true;
  }

  /**
   * Retrieves logs with pagination, time filtering, search, and sorting.
   * Uses iterate to scan values.
   */
  async getLogs(
    range: TimeRange,
    page: number,
    pageSize: number,
    filter?: LogFilter,
    sortField: SortField = 'timestamp',
    sortOrder: SortOrder = 'desc',
  ): Promise<{ items: UsageLogEntry[]; total: number }> {
    const startTime = this.getStartTime(range);
    const matches: UsageLogEntry[] = [];

    await this.logsStore.iterate<UsageLogEntry, void>((value, key) => {
      // 1. Fast Time Check via Key
      const ts = parseInt(key.split('_')[0], 10);
      if (ts < startTime) return;

      // 2. Apply Filters
      if (this.isMatch(value, filter)) {
        matches.push(value);
      }
    });

    // 3. Sort
    matches.sort((a, b) => {
      let valA: number;
      let valB: number;

      switch (sortField) {
        case 'totalTokens':
          valA = a.totalTokens;
          valB = b.totalTokens;
          break;
        case 'duration':
          valA = a.duration || 0;
          valB = b.duration || 0;
          break;
        case 'timestamp':
        default:
          valA = a.timestamp;
          valB = b.timestamp;
          break;
      }

      return sortOrder === 'asc' ? valA - valB : valB - valA;
    });

    const total = matches.length;
    const startIdx = (page - 1) * pageSize;
    const endIdx = startIdx + pageSize;
    const items = matches.slice(startIdx, endIdx);

    return { items, total };
  }

  /**
   * Aggregates data for time-series charts.
   * Groups data into buckets suitable for the time range.
   */
  async getChartData(range: TimeRange, filter?: LogFilter): Promise<UsageChartPoint[]> {
    const startTime = this.getStartTime(range);
    const points: Record<number, UsageChartPoint> = {};

    // Determine bucket size (ms)
    let bucketSize = 0;
    switch (range) {
      case '5m':
        bucketSize = 10 * 1000; // 10s -> ~30 buckets
        break;
      case '15m':
        bucketSize = 30 * 1000; // 30s -> ~30 buckets
        break;
      case '1h':
        bucketSize = 2 * 60 * 1000; // 2m -> ~30 buckets
        break;
      case '4h':
        bucketSize = 10 * 60 * 1000; // 10m -> ~24 buckets
        break;
      case '12h':
        bucketSize = 30 * 60 * 1000; // 30m -> ~24 buckets
        break;
      case '24h':
        bucketSize = 60 * 60 * 1000; // 1h -> 24 buckets
        break;
      case '7d':
        bucketSize = 6 * 60 * 60 * 1000; // 6h -> 28 buckets
        break;
      case '30d':
        bucketSize = 24 * 60 * 60 * 1000; // 1d -> 30 buckets
        break;
      case '90d':
        bucketSize = 3 * 24 * 60 * 60 * 1000; // 3d -> 30 buckets
        break;
      case 'all':
      default:
        bucketSize = 24 * 60 * 60 * 1000; // 1d default
        break;
    }

    await this.logsStore.iterate<UsageLogEntry, void>((value, key) => {
      const ts = parseInt(key.split('_')[0], 10);
      if (ts < startTime) return;

      if (!this.isMatch(value, filter)) return;

      // Normalize timestamp to bucket
      const bucketTs = Math.floor(ts / bucketSize) * bucketSize;

      if (!points[bucketTs]) {
        points[bucketTs] = { timestamp: bucketTs, input: 0, output: 0 };
      }

      points[bucketTs].input += value.inputTokens;
      points[bucketTs].output += value.outputTokens;
    });

    // Convert to array and sort
    const result = Object.values(points).sort((a, b) => a.timestamp - b.timestamp);

    return result;
  }

  /**
   * Calculates statistics for a given time range.
   */
  async getStats(range: TimeRange, filter?: LogFilter): Promise<UsageStats> {
    const startTime = this.getStartTime(range);

    const stats: UsageStats = {
      totalInput: 0,
      totalOutput: 0,
      totalRequests: 0,
      byModel: {},
      bySource: {},
    };

    await this.logsStore.iterate<UsageLogEntry, void>((value, key) => {
      const ts = parseInt(key.split('_')[0], 10);
      if (ts < startTime) return;

      if (!this.isMatch(value, filter)) return;

      stats.totalInput += value.inputTokens;
      stats.totalOutput += value.outputTokens;
      stats.totalRequests++;

      // By Model
      if (!stats.byModel[value.model]) {
        stats.byModel[value.model] = { input: 0, output: 0, requests: 0 };
      }
      stats.byModel[value.model].input += value.inputTokens;
      stats.byModel[value.model].output += value.outputTokens;
      stats.byModel[value.model].requests++;

      // By Source
      const source = value.source || 'unknown';
      if (!stats.bySource[source]) {
        stats.bySource[source] = { input: 0, output: 0, requests: 0 };
      }
      stats.bySource[source].input += value.inputTokens;
      stats.bySource[source].output += value.outputTokens;
      stats.bySource[source].requests++;
    });

    return stats;
  }

  async clearLogs() {
    await this.logsStore.clear();
  }

  async clearAll() {
    await this.clearLogs();
    await this.clearCaptures();
  }
}
