import { doc, getDoc, getDocFromServer, runTransaction, onSnapshot } from 'firebase/firestore';
import { db } from '../firebase';
import firebaseConfig from '../../firebase-applet-config.json';
import { SystemData, SalesRecord, SalespersonRole, ImportBatch, SalespersonConfig } from '../types';
import { getLocalSystemData, saveLocalSystemData, formatTimestampToSeconds, getCurrentTimestampSeconds } from './storage';

const SYSTEM_COLLECTION = 'system';
const APP_STATE_DOC = 'app_state';

export type DataSourceType = 'cloud' | 'server' | 'static' | 'local';
let lastResolvedDataSource: DataSourceType = 'cloud';

export function getLastDataSource(): DataSourceType {
  return lastResolvedDataSource;
}

function isServerAvailable(): boolean {
  // If running on static hosting (e.g. GitHub Pages: github.io), server /api does not exist.
  if (typeof window !== 'undefined') {
    const host = window.location.hostname;
    if (host.includes('github.io') || host.includes('pages.dev')) {
      return false;
    }
  }
  return true;
}

/**
 * Deep sanitization for Firestore:
 * Firestore strictly forbids `undefined` in document objects and array elements.
 * Recursively strips undefined keys from objects, and converts undefined in arrays to null.
 */
export function sanitizeForFirestore<T>(val: T): T {
  if (val === undefined) return null as unknown as T;
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeForFirestore(item)) as unknown as T;
  }
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(val as Record<string, any>)) {
    if (v !== undefined) {
      clean[k] = sanitizeForFirestore(v);
    }
  }
  return clean as T;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: any;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

function decodeFirestoreValue(val: any): any {
  if (!val || typeof val !== 'object') return val;
  if ('nullValue' in val) return null;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) {
    const arr = val.arrayValue?.values;
    return Array.isArray(arr) ? arr.map(decodeFirestoreValue) : [];
  }
  if ('mapValue' in val) {
    const fields = val.mapValue?.fields;
    if (!fields || typeof fields !== 'object') return {};
    const obj: Record<string, any> = {};
    for (const [k, v] of Object.entries(fields)) {
      obj[k] = decodeFirestoreValue(v);
    }
    return obj;
  }
  return null;
}

/**
 * Direct HTTP REST API reader for Firestore.
 * Uses standard compressed HTTPS GET without WebChannel/LongPolling/IndexedDB overhead,
 * making it dramatically faster and more reliable on iOS Safari & mobile cellular/VPN networks.
 */
export async function fetchFirestoreViaRest(timeoutMs: number = 10000): Promise<SystemData | null> {
  try {
    const dbId = firebaseConfig.firestoreDatabaseId || '(default)';
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      firebaseConfig.projectId
    )}/databases/${encodeURIComponent(dbId)}/documents/${SYSTEM_COLLECTION}/${APP_STATE_DOC}?key=${encodeURIComponent(
      firebaseConfig.apiKey
    )}&_t=${Date.now()}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      cache: 'no-store',
    });
    clearTimeout(timer);

    if (!res.ok) return null;
    const json = await res.json();
    if (!json || !json.fields || typeof json.fields !== 'object') return null;

    const decoded = decodeFirestoreValue({ mapValue: { fields: json.fields } }) as SystemData;
    if (decoded && Array.isArray(decoded.batches) && Array.isArray(decoded.records)) {
      return decoded;
    }
  } catch (err) {
    // REST read failed or timed out
  }
  return null;
}

/**
 * Direct Firebase SDK server-forced read (bypasses local SDK cache).
 */
async function fetchFirestoreViaSdkServer(timeoutMs: number = 10000): Promise<SystemData | null> {
  try {
    const docRef = doc(db, SYSTEM_COLLECTION, APP_STATE_DOC);
    const snap = await withTimeout(getDocFromServer(docRef), timeoutMs);
    if (snap && snap.exists()) {
      const cloudData = snap.data() as SystemData;
      if (cloudData && Array.isArray(cloudData.batches) && Array.isArray(cloudData.records)) {
        return cloudData;
      }
    }
  } catch (err) {
    // Fallback to normal getDoc if getDocFromServer fails
    try {
      const docRef = doc(db, SYSTEM_COLLECTION, APP_STATE_DOC);
      const snap = await withTimeout(getDoc(docRef), 4000);
      if (snap && snap.exists()) {
        const cloudData = snap.data() as SystemData;
        if (cloudData && Array.isArray(cloudData.batches) && Array.isArray(cloudData.records)) {
          return cloudData;
        }
      }
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Fetch live cloud data by racing REST API and Firebase SDK server read.
 * Resolves immediately as soon as either returns valid cloud data!
 */
async function fetchLiveCloudData(timeoutMs: number = 10000): Promise<SystemData | null> {
  const restPromise = fetchFirestoreViaRest(timeoutMs);
  const sdkPromise = fetchFirestoreViaSdkServer(timeoutMs);

  return new Promise<SystemData | null>((resolve) => {
    let settledCount = 0;
    let resolved = false;

    const handleResult = (res: SystemData | null) => {
      settledCount++;
      if (!resolved && res && Array.isArray(res.batches) && Array.isArray(res.records)) {
        resolved = true;
        resolve(res);
        return;
      }
      if (!resolved && settledCount >= 2) {
        resolved = true;
        resolve(null);
      }
    };

    restPromise.then(handleResult).catch(() => handleResult(null));
    sdkPromise.then(handleResult).catch(() => handleResult(null));
  });
}

/**
 * Fetch static pre-bundled data.json asset from current deployment origin (e.g. GitHub Pages)
 */
async function fetchStaticSnapshot(): Promise<SystemData | null> {
  if (typeof window === 'undefined') return null;
  try {
    const baseUrl = (import.meta as any).env?.BASE_URL || '/';
    const cleanBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(`${cleanBase}data.json?_t=${Date.now()}`, {
      signal: controller.signal,
      cache: 'no-store',
      headers: {
        'Cache-Control': 'no-cache, no-store',
        Pragma: 'no-cache',
      },
    });
    clearTimeout(timer);
    if (res.ok) {
      const parsed = (await res.json()) as SystemData;
      if (parsed && Array.isArray(parsed.batches) && Array.isArray(parsed.records)) {
        return parsed;
      }
    }
  } catch (e) {
    // static snapshot not reachable
  }
  return null;
}

function pickNewerData(a: SystemData, b: SystemData): SystemData {
  const tsA = a.lastImportTimestamp || 0;
  const tsB = b.lastImportTimestamp || 0;
  if (tsB !== tsA) return tsB > tsA ? b : a;
  const upA = new Date(a.updatedAt || 0).getTime();
  const upB = new Date(b.updatedAt || 0).getTime();
  if (upB !== upA) return upB > upA ? b : a;
  return (b.records?.length || 0) > (a.records?.length || 0) ? b : a;
}

/**
 * Fetch authoritative SystemData:
 * 1. If backend exists, fetch /api/data (with 2.5s timeout).
 * 2. In parallel, read live Firestore via fast REST API + SDK getDocFromServer (up to 10s on static hosts, 3.5s cap if server already answered).
 * 3. Always select whichever live source has the newest timestamp/updatedAt.
 * 4. ONLY if both server & live cloud reads fail completely, fall back to static snapshot (data.json) or local memory.
 */
export async function fetchAuthoritativeData(): Promise<SystemData | null> {
  const serverAvailable = isServerAvailable();

  const serverPromise: Promise<SystemData | null> = serverAvailable
    ? (async () => {
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 2500);
          const res = await fetch(`/api/data?_t=${Date.now()}`, {
            signal: controller.signal,
            cache: 'no-store',
            headers: {
              'Cache-Control': 'no-cache, no-store, must-revalidate',
              'Pragma': 'no-cache',
            },
          });
          clearTimeout(timeoutId);
          if (res.ok) {
            const json = (await res.json()) as SystemData;
            if (json && Array.isArray(json.batches) && Array.isArray(json.records)) {
              return json;
            }
          }
        } catch {
          // Server not reachable
        }
        return null;
      })()
    : Promise.resolve(null);

  const cloudPromise = fetchLiveCloudData(10000);

  const serverData = await serverPromise;
  // If server already responded cleanly, give cloud REST up to 3s to confirm/override stale server instances (e.g., ais-pre)
  const cloudData = serverData
    ? await withTimeout(cloudPromise, 3000).catch(() => null)
    : await cloudPromise;

  if (cloudData && serverData) {
    const chosen = pickNewerData(cloudData, serverData);
    lastResolvedDataSource = chosen === cloudData ? 'cloud' : 'server';
    saveLocalSystemData(chosen);
    return chosen;
  }

  if (cloudData) {
    lastResolvedDataSource = 'cloud';
    saveLocalSystemData(cloudData);
    return cloudData;
  }

  if (serverData) {
    lastResolvedDataSource = 'server';
    saveLocalSystemData(serverData);
    return serverData;
  }

  // Only reach here if BOTH live cloud & server failed/unreachable
  const staticData = await fetchStaticSnapshot();
  if (staticData) {
    lastResolvedDataSource = 'static';
    saveLocalSystemData(staticData);
    return staticData;
  }

  lastResolvedDataSource = 'local';
  return getLocalSystemData();
}

/**
 * Perform an atomic transaction mutation on Firestore app_state.
 * Ensures multi-user concurrency, prevents stale overwrites,
 * and programmatically sanitizes all payloads to prevent Firestore undefined crashes!
 */
export async function mutateFirestoreAppState(
  mutationFn: (current: SystemData) => SystemData
): Promise<SystemData> {
  const docRef = doc(db, SYSTEM_COLLECTION, APP_STATE_DOC);
  const result = await runTransaction(db, async (transaction) => {
    const snap = await transaction.get(docRef);
    let currentData: SystemData;
    if (snap.exists()) {
      currentData = snap.data() as SystemData;
    } else {
      currentData = {
        batches: [],
        records: [],
        configs: {},
        viewPasswordEnabled: true,
        lastImportTime: '',
        lastImportTimestamp: 0,
        updatedAt: new Date().toISOString(),
      };
    }

    const nextData = mutationFn(currentData);
    // Maintain mandatory fields
    const nowSeconds = getCurrentTimestampSeconds();
    const nowFormatted = formatTimestampToSeconds();

    const finalizedData: SystemData = {
      batches: nextData.batches || [],
      records: nextData.records || [],
      configs: nextData.configs || {},
      passwordHash: nextData.passwordHash ?? currentData.passwordHash,
      viewPasswordHash: nextData.viewPasswordHash ?? currentData.viewPasswordHash,
      viewPasswordEnabled: nextData.viewPasswordEnabled !== undefined ? nextData.viewPasswordEnabled : currentData.viewPasswordEnabled,
      updatedAt: new Date().toISOString(),
      lastImportTime: nextData.lastImportTime || currentData.lastImportTime || nowFormatted,
      lastImportTimestamp: Math.max(
        nextData.lastImportTimestamp || 0,
        currentData.lastImportTimestamp || 0,
        nowSeconds
      ),
    };

    // Thoroughly remove any `undefined` fields before writing to Firestore
    const sanitizedData = sanitizeForFirestore(finalizedData);

    transaction.set(docRef, sanitizedData);
    return sanitizedData;
  });

  saveLocalSystemData(result);
  return result;
}

// Direct Firestore Atomic Mutators used when running statically or when /api is unavailable

export async function firestoreImportData(
  month: string,
  fileName: string,
  records: SalesRecord[]
): Promise<SystemData> {
  return mutateFirestoreAppState((current) => {
    const nowFormatted = formatTimestampToSeconds();
    const nowSeconds = getCurrentTimestampSeconds();
    const batchId = `batch_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    const newBatch: ImportBatch = {
      id: batchId,
      month,
      fileName,
      uploadedAt: nowFormatted,
      uploadedTimestamp: nowSeconds,
      recordCount: records.length,
      totalAmount: records.reduce((sum, r) => sum + (Number(r.amount) || 0), 0),
    };

    const newRecords: SalesRecord[] = records.map((r, idx) => ({
      ...r,
      id: r.id || `rec_${batchId}_${idx}_${Math.random().toString(36).substring(2, 6)}`,
      batchId,
      month: r.month || month,
    }));

    return {
      ...current,
      batches: [newBatch, ...(current.batches || [])],
      records: [...(current.records || []), ...newRecords],
      lastImportTime: nowFormatted,
      lastImportTimestamp: nowSeconds,
    };
  });
}

export async function firestoreDeleteBatch(batchId: string): Promise<SystemData> {
  return mutateFirestoreAppState((current) => {
    return {
      ...current,
      batches: (current.batches || []).filter((b) => b.id !== batchId),
      records: (current.records || []).filter((r) => r.batchId !== batchId),
    };
  });
}

export async function firestoreUpdateRecord(record: SalesRecord): Promise<SystemData> {
  return mutateFirestoreAppState((current) => {
    // Ensure salesperson has a configuration entry if modified
    const configs = { ...(current.configs || {}) };
    const sp = record.salesperson?.trim();
    if (sp && !configs[sp]) {
      configs[sp] = {
        salesperson: sp,
        role: '普通课程顾问',
        otherAmountByMonth: {},
      };
    }

    return {
      ...current,
      records: (current.records || []).map((r) => (r.id === record.id ? record : r)),
      configs,
    };
  });
}

export async function firestoreDeleteRecord(recordId: string): Promise<SystemData> {
  return mutateFirestoreAppState((current) => {
    return {
      ...current,
      records: (current.records || []).filter((r) => r.id !== recordId),
    };
  });
}

export async function firestoreUpdateConfig(params: {
  salesperson: string;
  role?: SalespersonRole;
  month?: string;
  otherAmount?: number;
  customNewRate?: number | null;
}): Promise<SystemData> {
  return mutateFirestoreAppState((current) => {
    const configs: Record<string, SalespersonConfig> = { ...(current.configs || {}) };
    const cur = configs[params.salesperson] || {
      salesperson: params.salesperson,
      role: '普通课程顾问',
      otherAmountByMonth: {},
    };

    const updated: SalespersonConfig = {
      ...cur,
      role: params.role || cur.role,
      customNewRate: params.customNewRate !== undefined ? (params.customNewRate ?? undefined) : cur.customNewRate,
      otherAmountByMonth: { ...(cur.otherAmountByMonth || {}) },
    };

    if (params.month && params.otherAmount !== undefined) {
      if (!updated.otherAmountByMonth) updated.otherAmountByMonth = {};
      updated.otherAmountByMonth[params.month] = params.otherAmount;
    }

    configs[params.salesperson] = updated;
    return {
      ...current,
      configs,
    };
  });
}

export async function firestoreSetPassword(passwordHash: string): Promise<SystemData> {
  return mutateFirestoreAppState((current) => ({
    ...current,
    passwordHash,
  }));
}

export async function firestoreSetViewPassword(
  viewPasswordHash: string,
  enabled: boolean = true
): Promise<SystemData> {
  return mutateFirestoreAppState((current) => ({
    ...current,
    viewPasswordHash,
    viewPasswordEnabled: enabled,
  }));
}

export async function firestoreResetData(): Promise<SystemData> {
  return mutateFirestoreAppState((current) => ({
    batches: [],
    records: [],
    configs: {},
    passwordHash: current.passwordHash,
    viewPasswordHash: current.viewPasswordHash,
    viewPasswordEnabled: current.viewPasswordEnabled,
    lastImportTime: '',
    lastImportTimestamp: 0,
    updatedAt: new Date().toISOString(),
  }));
}

export type Unsubscribe = () => void;

/**
 * Real-time listener for server and cloud authoritative data updates:
 * - Listens to direct Firestore onSnapshot doc updates (works on GitHub Pages & mobile Safari seamlessly!)
 * - If running with Node.js backend, also connects to SSE /api/events for microsecond local updates.
 */
export function subscribeToCloudSystemData(
  onUpdate: (data: SystemData) => void,
  _onNotFound?: () => void,
  _onError?: (error: Error) => void
): Unsubscribe {
  let isUnsubscribed = false;
  let sseSource: EventSource | null = null;
  let unsubscribeFirestore: (() => void) | null = null;
  let pollInterval: ReturnType<typeof setInterval> | null = null;
  let lastSeenVersion = '';

  const emitIfChanged = (incoming: SystemData, source: DataSourceType) => {
    if (isUnsubscribed) return;
    const versionKey = `${incoming.lastImportTimestamp || 0}|${incoming.updatedAt || ''}|${incoming.records?.length || 0}|${incoming.viewPasswordHash || ''}`;
    if (versionKey === lastSeenVersion) return;
    lastSeenVersion = versionKey;
    lastResolvedDataSource = source;
    saveLocalSystemData(incoming);
    onUpdate(incoming);
  };

  // 1. Direct Firestore realtime listener (Reliable across all hosts: GitHub Pages, Cloud Run, Local)
  try {
    const docRef = doc(db, SYSTEM_COLLECTION, APP_STATE_DOC);
    unsubscribeFirestore = onSnapshot(
      docRef,
      (snapshot) => {
        if (isUnsubscribed) return;
        if (snapshot.exists()) {
          const cloudData = snapshot.data() as SystemData;
          if (cloudData && Array.isArray(cloudData.batches) && Array.isArray(cloudData.records)) {
            emitIfChanged(cloudData, 'cloud');
          }
        }
      },
      (err) => {
        console.warn('Firestore onSnapshot notice:', err);
        if (_onError) _onError(err);
      }
    );
  } catch (err) {
    console.warn('Could not register Firestore listener:', err);
  }

  // 2. Lightweight REST polling fallback (every 20s when visible) for mobile Safari where WebChannel may stall
  if (typeof window !== 'undefined') {
    pollInterval = setInterval(async () => {
      if (isUnsubscribed || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) return;
      const restData = await fetchFirestoreViaRest(8000);
      if (restData && !isUnsubscribed) {
        emitIfChanged(restData, 'cloud');
      }
    }, 20000);
  }

  // 3. Server-Sent Events (SSE) listener if backend is running
  if (isServerAvailable() && typeof window !== 'undefined' && typeof EventSource !== 'undefined') {
    try {
      sseSource = new EventSource('/api/events');
      sseSource.addEventListener('data_update', async () => {
        if (isUnsubscribed) return;
        const fresh = await fetchAuthoritativeData();
        if (fresh && !isUnsubscribed) {
          emitIfChanged(fresh, lastResolvedDataSource);
        }
      });
      sseSource.onerror = () => {
        // SSE error on static host is completely normal, silence it
      };
    } catch (e) {
      // ignore
    }
  }

  return () => {
    isUnsubscribed = true;
    if (unsubscribeFirestore) unsubscribeFirestore();
    if (pollInterval) clearInterval(pollInterval);
    if (sseSource) sseSource.close();
  };
}
