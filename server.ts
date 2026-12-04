import express from 'express';
import path from 'path';
import fs from 'fs';
import { createServer as createViteServer } from 'vite';
import * as XLSX from 'xlsx';
import { initializeApp, getApps, getApp } from 'firebase/app';
import { getFirestore, doc, getDoc, setDoc, onSnapshot } from 'firebase/firestore';
import { SystemData, ImportBatch, SalesRecord, SalespersonConfig } from './src/types';

const app = express();
const PORT = 3000;

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const DATA_DIR = path.join(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

// Initialize Firestore on Node.js server side (using getFirestore for Node compatibility)
let serverDb: any = null;
const firebaseConfigPath = path.join(process.cwd(), 'firebase-applet-config.json');
if (fs.existsSync(firebaseConfigPath)) {
  try {
    const config = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf-8'));
    const serverApp = getApps().length > 0 ? getApp() : initializeApp(config, 'backend_server_app');
    serverDb = config.firestoreDatabaseId
      ? getFirestore(serverApp, config.firestoreDatabaseId)
      : getFirestore(serverApp);
    console.log('Server-side Firestore initialized successfully.');
  } catch (err) {
    console.warn('Failed to initialize server-side Firestore:', err);
  }
}

// Helper for precise timestamps accurate to seconds
function formatTimestampToSeconds(d?: Date | number | string): string {
  const date = d ? new Date(d) : new Date();
  if (isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  const seconds = pad(date.getSeconds());
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

function getNowPrecise() {
  const now = new Date();
  return {
    formatted: formatTimestampToSeconds(now),
    timestamp: Math.floor(now.getTime() / 1000),
    iso: now.toISOString(),
  };
}

// Local disk cache fallback
function getLocalDiskData(): SystemData {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(DB_FILE)) {
      const now = getNowPrecise();
      const initial: SystemData = {
        batches: [],
        records: [],
        configs: {},
        passwordHash: '615ed7fb1504b0c724a296d7a69e6c7b2f9ea2c57c1d8206c5afdf392ebdfd25',
        viewPasswordHash: '9800a8677d99e5f6968d7357e44006388b09d3b6a8676d0f930fbaa63d02330d',
        viewPasswordEnabled: true,
        lastImportTime: '',
        lastImportTimestamp: 0,
        updatedAt: now.iso,
      };
      fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2), 'utf-8');
      return initial;
    }
    const content = fs.readFileSync(DB_FILE, 'utf-8');
    const parsed = JSON.parse(content) as SystemData;

    // Ensure lastImportTime and lastImportTimestamp are populated accurately to seconds
    if (!parsed.lastImportTime && parsed.batches && parsed.batches.length > 0) {
      const sortedBatches = [...parsed.batches].sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());
      const latestBatch = sortedBatches[0];
      parsed.lastImportTime = formatTimestampToSeconds(latestBatch.uploadedAt);
      parsed.lastImportTimestamp = Math.floor(new Date(latestBatch.uploadedAt).getTime() / 1000);
      saveLocalDiskData(parsed);
    }

    return parsed;
  } catch (err) {
    console.error('Error reading system data from disk:', err);
    return { batches: [], records: [], configs: {}, viewPasswordEnabled: true };
  }
}

function saveLocalDiskData(data: SystemData) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), 'utf-8');
    const publicDataFile = path.join(process.cwd(), 'public', 'data.json');
    if (fs.existsSync(path.dirname(publicDataFile))) {
      fs.writeFileSync(publicDataFile, JSON.stringify(data, null, 2), 'utf-8');
    }
  } catch (err) {
    console.error('Error saving system data to disk:', err);
  }
}

// SSE Real-time Broadcaster for multi-browser and multi-device sync
const sseClients = new Set<express.Response>();

function broadcastDataChange(data: SystemData) {
  const payload = JSON.stringify({
    lastImportTime: data.lastImportTime || '',
    lastImportTimestamp: data.lastImportTimestamp || 0,
    updatedAt: data.updatedAt || '',
    batchesCount: data.batches?.length || 0,
    recordsCount: data.records?.length || 0,
  });
  const message = `event: data_update\ndata: ${payload}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(message);
    } catch (e) {
      sseClients.delete(client);
    }
  }
}

// Master in-memory state initialized from disk
let cachedMasterData: SystemData = getLocalDiskData();
let lastFirestoreReconcileAt = 0;

function isCloudNewerThanCache(cloudData: SystemData, current: SystemData): boolean {
  const cloudTs = cloudData.lastImportTimestamp || (cloudData.lastImportTime ? Math.floor(new Date(cloudData.lastImportTime).getTime() / 1000) : 0);
  const diskTs = current.lastImportTimestamp || (current.lastImportTime ? Math.floor(new Date(current.lastImportTime).getTime() / 1000) : 0);
  if (cloudTs !== diskTs) return cloudTs > diskTs;
  const cloudUpdated = new Date(cloudData.updatedAt || 0).getTime();
  const diskUpdated = new Date(current.updatedAt || 0).getTime();
  if (cloudUpdated !== diskUpdated) return cloudUpdated > diskUpdated;
  return (cloudData.records?.length || 0) > (current.records?.length || 0);
}

// Reconcile memory/disk with live Firestore (throttled on reads, forced before mutations)
async function reconcileWithFirestore(force: boolean = false): Promise<void> {
  if (!serverDb) return;
  const now = Date.now();
  if (!force && now - lastFirestoreReconcileAt < 4000) {
    return;
  }
  lastFirestoreReconcileAt = now;
  try {
    const docRef = doc(serverDb, 'system', 'app_state');
    const snap = await Promise.race([
      getDoc(docRef),
      new Promise<any>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3500)),
    ]);
    if (snap && snap.exists && snap.exists()) {
      const cloudData = snap.data() as SystemData;
      if (cloudData && Array.isArray(cloudData.batches) && Array.isArray(cloudData.records)) {
        if (isCloudNewerThanCache(cloudData, cachedMasterData)) {
          console.log(`[Persistence] Synced newer state from Firestore (batches: ${cloudData.batches.length}, records: ${cloudData.records.length})`);
          cachedMasterData = cloudData;
          saveLocalDiskData(cloudData);
          broadcastDataChange(cloudData);
        }
      }
    }
  } catch (err) {
    // Ignore transient timeout, serve cachedMasterData
  }
}

// On startup, reconcile with Firestore and subscribe to live updates
async function initServerPersistence() {
  if (!serverDb) return;
  try {
    const docRef = doc(serverDb, 'system', 'app_state');
    const snap = await Promise.race([
      getDoc(docRef),
      new Promise<any>((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
    ]);

    if (snap && snap.exists && snap.exists()) {
      const cloudData = snap.data() as SystemData;
      if (cloudData && Array.isArray(cloudData.batches) && Array.isArray(cloudData.records)) {
        if (isCloudNewerThanCache(cloudData, cachedMasterData)) {
          console.log(`[Persistence] Loaded newer state from Firestore (batches: ${cloudData.batches.length}, records: ${cloudData.records.length})`);
          cachedMasterData = cloudData;
          saveLocalDiskData(cloudData);
        } else if (cachedMasterData.batches.length > 0 && isCloudNewerThanCache(cachedMasterData, cloudData)) {
          console.log(`[Persistence] Disk state is newer, mirroring to Firestore`);
          triggerFirestoreBackgroundSave(cachedMasterData).catch(() => {});
        }
      }
    } else if (cachedMasterData.batches.length > 0) {
      triggerFirestoreBackgroundSave(cachedMasterData).catch(() => {});
    }

    // Keep server state automatically in sync with external Firestore changes (e.g., from another container or GitHub Pages)
    onSnapshot(
      docRef,
      (liveSnap: any) => {
        if (liveSnap && liveSnap.exists && liveSnap.exists()) {
          const cloudData = liveSnap.data() as SystemData;
          if (cloudData && Array.isArray(cloudData.batches) && Array.isArray(cloudData.records)) {
            if (isCloudNewerThanCache(cloudData, cachedMasterData)) {
              cachedMasterData = cloudData;
              saveLocalDiskData(cloudData);
              broadcastDataChange(cloudData);
            }
          }
        }
      },
      (err: any) => {
        console.warn('[Persistence] Server Firestore onSnapshot notice:', err?.message || err);
      }
    );
  } catch (err) {
    console.warn('[Persistence] Firestore boot sync notice:', err);
  }
}
initServerPersistence();

// Authoritative data fetcher: checks Firestore if stale, returns latest state
async function getSystemDataAsync(forceCloudCheck: boolean = false): Promise<SystemData> {
  await reconcileWithFirestore(forceCloudCheck);
  return cachedMasterData;
}

let isFirestoreSaving = false;
let pendingFirestoreData: SystemData | null = null;
let currentSavePromise: Promise<void> | null = null;

function sanitizeForFirestore(val: any): any {
  if (val === undefined) return null;
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeForFirestore(item));
  }
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== undefined) {
      clean[k] = sanitizeForFirestore(v);
    }
  }
  return clean;
}

async function triggerFirestoreBackgroundSave(data: SystemData): Promise<void> {
  if (!serverDb) return;
  pendingFirestoreData = data;
  if (isFirestoreSaving && currentSavePromise) {
    return currentSavePromise;
  }

  isFirestoreSaving = true;
  currentSavePromise = (async () => {
    while (pendingFirestoreData) {
      const currentData = pendingFirestoreData;
      pendingFirestoreData = null;
      try {
        const docRef = doc(serverDb, 'system', 'app_state');
        const sanitizedData: SystemData = sanitizeForFirestore({
          batches: currentData.batches || [],
          records: currentData.records || [],
          configs: currentData.configs || {},
          passwordHash: currentData.passwordHash || '',
          viewPasswordHash: currentData.viewPasswordHash || '',
          viewPasswordEnabled: currentData.viewPasswordEnabled !== undefined ? currentData.viewPasswordEnabled : true,
          updatedAt: currentData.updatedAt || new Date().toISOString(),
          lastImportTime: currentData.lastImportTime || '',
          lastImportTimestamp: currentData.lastImportTimestamp || 0,
        });

        await setDoc(docRef, sanitizedData);
        console.log(`[Firestore Sync] Synced successfully (${sanitizedData.records.length} records, ${sanitizedData.batches.length} batches).`);
      } catch (err) {
        console.error('[Firestore Sync] Write failed:', err);
      }
    }
    isFirestoreSaving = false;
    currentSavePromise = null;
  })();

  return currentSavePromise;
}

// Authoritative state updater (RAM cache + disk + SSE broadcast + awaited Firestore sync up to 3.5s)
async function saveSystemDataAsync(data: SystemData) {
  if (!data.lastImportTime && data.batches && data.batches.length > 0) {
    const sortedBatches = [...data.batches].sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());
    const latestBatch = sortedBatches[0];
    data.lastImportTime = formatTimestampToSeconds(latestBatch.uploadedAt);
    data.lastImportTimestamp = Math.floor(new Date(latestBatch.uploadedAt).getTime() / 1000);
  }

  cachedMasterData = data;
  saveLocalDiskData(data);
  broadcastDataChange(data);

  // Wait up to 3.5s for Firestore write to complete before responding to client so mobile sees it immediately
  if (serverDb) {
    try {
      await Promise.race([
        triggerFirestoreBackgroundSave(data),
        new Promise((resolve) => setTimeout(resolve, 3500)),
      ]);
    } catch (err) {
      console.error('Firestore save error:', err);
    }
  }
}

// --- API ROUTES ---

// Server-Sent Events (SSE) route for real-time instant notification across all tabs/browsers
app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  sseClients.add(res);

  // Send initial ping to confirm stream
  res.write(`event: ping\ndata: "connected"\n\n`);

  req.on('close', () => {
    sseClients.delete(res);
  });
});

// Periodic heartbeat for SSE (every 15 seconds)
setInterval(() => {
  for (const client of sseClients) {
    try {
      client.write(`event: ping\ndata: "keepalive"\n\n`);
    } catch (e) {
      sseClients.delete(client);
    }
  }
}, 15000);

// Middleware or helper to verify role is not browse-only
function checkNotViewRole(req: express.Request, res: express.Response): boolean {
  const role = req.headers['x-auth-role'] || (req.body && req.body.authRole);
  if (role === 'view') {
    res.status(403).json({
      error: '浏览模式下禁止向服务器端同步或修改数据',
      code: 'FORBIDDEN_VIEW_MODE',
    });
    return false;
  }
  return true;
}

// Lightweight server status for fast conflict checks & polling
app.get('/api/status', async (req, res) => {
  try {
    const data = await getSystemDataAsync();
    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
      'Pragma': 'no-cache',
      'Expires': '0',
    });
    res.json({
      lastImportTime: data.lastImportTime || '',
      lastImportTimestamp: data.lastImportTimestamp || 0,
      updatedAt: data.updatedAt || '',
      batchesCount: data.batches?.length || 0,
      recordsCount: data.records?.length || 0,
    });
  } catch (err: any) {
    res.status(500).json({ error: '获取服务器状态失败' });
  }
});

// Sync endpoint: Strictly protected against stale clients attempting full-state overwrites
app.post('/api/sync', async (req, res) => {
  try {
    // Strictly read-only: return current authoritative data without permitting any overwrite
    const currentServerData = await getSystemDataAsync();
    return res.json({
      success: true,
      deprecated: true,
      message: '客户端整库同步已安全禁用，服务端为唯一权威数据源',
      data: currentServerData,
      lastImportTime: currentServerData.lastImportTime,
      lastImportTimestamp: currentServerData.lastImportTimestamp,
    });
  } catch (err: any) {
    res.status(500).json({ error: '同步服务异常' });
  }
});

// Get all system data with no-cache headers for Safari / iOS compatibility
app.get('/api/data', async (req, res) => {
  try {
    const data = await getSystemDataAsync();
    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
      'Pragma': 'no-cache',
      'Expires': '0',
      'Surrogate-Control': 'no-store',
    });
    res.json(data);
  } catch (err: any) {
    res.status(500).json({ error: '获取数据失败' });
  }
});

// Import batch & records with server timestamp recorded to seconds
app.post('/api/import', async (req, res) => {
  try {
    if (!checkNotViewRole(req, res)) return;

    const { month, fileName, records } = req.body;
    if (!records || !Array.isArray(records) || records.length === 0) {
      return res.status(400).json({ error: '没有包含有效的销售记录' });
    }

    const data = await getSystemDataAsync(true);
    const batchId = `batch_${Date.now()}`;
    const now = getNowPrecise();
    
    // Collect all distinct months from records
    const monthsInRecords = Array.from(new Set(records.map((r: any) => r.month))).filter(Boolean);
    const isMultiMonth = monthsInRecords.length > 1;

    const totalAmount = records.reduce((sum: number, r: any) => sum + (parseFloat(r.amount) || 0), 0);

    const newBatches: ImportBatch[] = [];
    if (isMultiMonth) {
      monthsInRecords.forEach((m: any, idx: number) => {
        const recsInMonth = records.filter((r: any) => r.month === m);
        newBatches.push({
          id: `${batchId}_m_${idx + 1}`,
          month: m,
          fileName: fileName ? `${fileName} (${m})` : `销售记录_${m}.xlsx`,
          uploadedAt: now.formatted,
          uploadedTimestamp: now.timestamp,
          recordCount: recsInMonth.length,
          totalAmount: recsInMonth.reduce((s: number, r: any) => s + (parseFloat(r.amount) || 0), 0),
        });
      });
    } else {
      const targetMonth = month || records[0]?.month || '2026-07';
      newBatches.push({
        id: batchId,
        month: targetMonth,
        fileName: fileName || `销售记录_${targetMonth}.xlsx`,
        uploadedAt: now.formatted,
        uploadedTimestamp: now.timestamp,
        recordCount: records.length,
        totalAmount,
      });
    }

    const formattedRecords: SalesRecord[] = records.map((r: any, idx: number) => {
      const rMonth = r.month || month || '2026-07';
      const rBatchId = isMultiMonth
        ? `${batchId}_m_${Math.max(0, monthsInRecords.indexOf(rMonth)) + 1}`
        : batchId;
      return {
        id: `${batchId}_${idx + 1}`,
        batchId: rBatchId,
        month: rMonth,
        date: r.date || `${rMonth}/1`,
        incomeName: r.incomeName || '未名学生',
        project: r.project || '通用课程',
        type: r.type || '新',
        amount: parseFloat(r.amount) || 0,
        salesperson: r.salesperson || '未名销售',
        teacher: r.teacher || '',
        notes: r.notes || '',
      };
    });

    // Check if salesperson exists in config, if not set default role
    formattedRecords.forEach((r) => {
      const sp = r.salesperson?.trim();
      if (sp && !data.configs[sp]) {
        data.configs[sp] = {
          salesperson: sp,
          role: '普通课程顾问',
          otherAmountByMonth: {},
        };
      }
    });

    data.batches.unshift(...newBatches);
    data.records.unshift(...formattedRecords);
    data.lastImportTime = now.formatted;
    data.lastImportTimestamp = now.timestamp;
    data.updatedAt = now.iso;

    await saveSystemDataAsync(data);

    res.json({
      success: true,
      count: formattedRecords.length,
      data,
      lastImportTime: now.formatted,
      lastImportTimestamp: now.timestamp,
    });
  } catch (err: any) {
    console.error('Import API error:', err);
    res.status(500).json({ error: err.message || '导入数据失败' });
  }
});

// Delete specific import batch
app.delete('/api/batches/:batchId', async (req, res) => {
  try {
    if (!checkNotViewRole(req, res)) return;
    const { batchId } = req.params;
    const data = await getSystemDataAsync(true);

    data.batches = data.batches.filter((b) => b.id !== batchId);
    data.records = data.records.filter((r) => r.batchId !== batchId);
    data.updatedAt = new Date().toISOString();

    await saveSystemDataAsync(data);
    res.json({ success: true, batchId, data });
  } catch (err: any) {
    res.status(500).json({ error: err.message || '删除导入失败' });
  }
});

// Update Single Record
app.put('/api/records/:recordId', async (req, res) => {
  try {
    if (!checkNotViewRole(req, res)) return;
    const { recordId } = req.params;
    const updatedFields = req.body;
    const data = await getSystemDataAsync(true);

    const idx = data.records.findIndex((r) => r.id === recordId);
    if (idx !== -1) {
      data.records[idx] = {
        ...data.records[idx],
        ...updatedFields,
        amount: typeof updatedFields.amount === 'number' ? updatedFields.amount : parseFloat(updatedFields.amount) || data.records[idx].amount,
      };

      // Ensure salesperson config exists if salesperson changed
      const sp = data.records[idx].salesperson?.trim();
      if (sp && !data.configs[sp]) {
        data.configs[sp] = {
          salesperson: sp,
          role: '普通课程顾问',
          otherAmountByMonth: {},
        };
      }

      data.updatedAt = new Date().toISOString();
      await saveSystemDataAsync(data);
      return res.json({ success: true, record: data.records[idx], data });
    } else {
      return res.status(404).json({ error: '未找到指定销售记录' });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message || '更新销售记录失败' });
  }
});

// Delete Single Record
app.delete('/api/records/:recordId', async (req, res) => {
  try {
    if (!checkNotViewRole(req, res)) return;
    const { recordId } = req.params;
    const data = await getSystemDataAsync(true);

    const initialLength = data.records.length;
    data.records = data.records.filter((r) => r.id !== recordId);

    if (data.records.length < initialLength) {
      data.updatedAt = new Date().toISOString();
      await saveSystemDataAsync(data);
      return res.json({ success: true, recordId, data });
    } else {
      return res.status(404).json({ error: '未找到指定销售记录' });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message || '删除销售记录失败' });
  }
});

// Update Salesperson Config (Role, Custom New Rate, and Other Amount)
app.put('/api/salesperson-config', async (req, res) => {
  try {
    if (!checkNotViewRole(req, res)) return;
    const { salesperson, role, month, otherAmount, customNewRate } = req.body;
    if (!salesperson) {
      return res.status(400).json({ error: '销售人姓名不能为空' });
    }

    const data = await getSystemDataAsync(true);
    if (!data.configs[salesperson]) {
      data.configs[salesperson] = {
        salesperson,
        role: role || '普通课程顾问',
        otherAmountByMonth: {},
      };
    }

    if (role) {
      data.configs[salesperson].role = role;
    }

    if (customNewRate === null) {
      delete data.configs[salesperson].customNewRate;
    } else if (typeof customNewRate === 'number' && !isNaN(customNewRate)) {
      data.configs[salesperson].customNewRate = customNewRate;
    }

    if (month && typeof otherAmount === 'number') {
      if (!data.configs[salesperson].otherAmountByMonth) {
        data.configs[salesperson].otherAmountByMonth = {};
      }
      data.configs[salesperson].otherAmountByMonth![month] = otherAmount;
    }

    data.updatedAt = new Date().toISOString();
    await saveSystemDataAsync(data);
    res.json({ success: true, config: data.configs[salesperson], data });
  } catch (err: any) {
    res.status(500).json({ error: err.message || '更新配置失败' });
  }
});

// Update / Set Admin Password
app.put('/api/auth/password', async (req, res) => {
  try {
    if (!checkNotViewRole(req, res)) return;
    const { passwordHash } = req.body;
    if (!passwordHash) {
      return res.status(400).json({ error: '密码哈希不能为空' });
    }
    const data = await getSystemDataAsync(true);
    data.passwordHash = passwordHash;
    data.updatedAt = new Date().toISOString();
    await saveSystemDataAsync(data);
    res.json({ success: true, passwordHash, data });
  } catch (err: any) {
    res.status(500).json({ error: err.message || '设置密码失败' });
  }
});

// Update / Set View Password
app.put('/api/auth/view-password', async (req, res) => {
  try {
    if (!checkNotViewRole(req, res)) return;
    const { viewPasswordHash, enabled } = req.body;
    if (!viewPasswordHash) {
      return res.status(400).json({ error: '浏览密码哈希不能为空' });
    }
    const data = await getSystemDataAsync(true);
    data.viewPasswordHash = viewPasswordHash;
    data.viewPasswordEnabled = enabled !== undefined ? enabled : true;
    data.updatedAt = new Date().toISOString();
    await saveSystemDataAsync(data);
    res.json({ success: true, viewPasswordHash, enabled: data.viewPasswordEnabled, data });
  } catch (err: any) {
    res.status(500).json({ error: err.message || '设置浏览密码失败' });
  }
});

// Reset / Clear All Data
app.post('/api/reset', async (req, res) => {
  try {
    if (!checkNotViewRole(req, res)) return;
    const current = await getSystemDataAsync(true);
    const emptyData: SystemData = {
      batches: [],
      records: [],
      configs: {},
      passwordHash: current.passwordHash,
      viewPasswordHash: current.viewPasswordHash,
      viewPasswordEnabled: current.viewPasswordEnabled,
      lastImportTime: '',
      lastImportTimestamp: 0,
      updatedAt: new Date().toISOString(),
    };
    await saveSystemDataAsync(emptyData);
    res.json({ success: true, data: emptyData });
  } catch (err: any) {
    res.status(500).json({ error: err.message || '重置数据失败' });
  }
});

// Download Sample Excel Template
app.get('/api/sample-excel', (req, res) => {
  try {
    const wb = XLSX.utils.book_new();
    const sampleRows = [
      {
        日期: '2026/7/1',
        收入: '张小明',
        项目: '少儿美术',
        类型: '新',
        金额: 3800,
        销售人: '王顾问',
        老师: '李老师',
        备注: '标准年卡课程',
      },
      {
        日期: '2026/7/2',
        收入: '李思思',
        项目: '硬笔书法',
        类型: '新',
        金额: 4500,
        销售人: '王顾问',
        老师: '陈老师',
        备注: '暑期班+硬笔套装',
      },
      {
        日期: '2026/7/3',
        收入: '赵雷',
        项目: '少儿英语',
        类型: '续',
        金额: 8000,
        销售人: '王顾问',
        老师: '张老师',
        备注: '续费两年套餐',
      },
      {
        日期: '2026/7/5',
        收入: '孙悟空',
        项目: '夏令营集训',
        类型: '集训',
        金额: 6800,
        销售人: '王顾问',
        老师: '李老师',
        备注: '7天闭环特训',
      },
      {
        日期: '2026/7/6',
        收入: '钱七',
        项目: '少儿美术',
        类型: '新',
        金额: 12000,
        销售人: '王顾问',
        老师: '李老师',
        备注: '三年VIP班',
      },
      {
        日期: '2026/7/10',
        收入: '吴九',
        项目: '硬笔书法',
        类型: '续',
        金额: 45000,
        销售人: '王顾问',
        老师: '陈老师',
        备注: '老学员高额续费',
      },
      {
        日期: '2026/7/12',
        收入: '郑十',
        项目: '少儿美术',
        类型: '续',
        金额: 10000,
        销售人: '王顾问',
        老师: '',
        备注: '无指定老师续费',
      },
      {
        日期: '2026/7/15',
        收入: '林一',
        项目: '少儿英语',
        类型: '新',
        金额: 22000,
        销售人: '张顾问',
        老师: '张老师',
        备注: '非自主招生顾问招收',
      },
    ];

    const ws = XLSX.utils.json_to_sheet(sampleRows);
    XLSX.utils.book_append_sheet(wb, ws, '销售记录');

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="培训学校销售记录模板.xlsx"');
    res.send(buf);
  } catch (err: any) {
    res.status(500).send('生成模板文件失败');
  }
});

// START SERVER / VITE MIDDLEWARE
async function start() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use('/sales-commission', express.static(distPath));
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

start();
