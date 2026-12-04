/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { SystemData, SalespersonRole, SalesRecord } from './types';
import {
  generateSalespersonSummaries,
  generateTeacherSummaries,
  generateProjectSummaries,
  generateTypeSummaries,
} from './utils/calculations';
import { exportExcelWorkbook } from './utils/excel';
import {
  generateAndDownloadSampleExcel,
  EMPTY_SYSTEM_DATA,
} from './utils/storage';
import {
  apiFetchData,
  apiImportData,
  apiDeleteBatch,
  apiUpdateRecord,
  apiDeleteRecord,
  apiUpdateConfig,
  apiSetPassword,
  apiSetViewPassword,
  apiResetData,
} from './services/api';
import {
  subscribeToCloudSystemData,
  getLastDataSource,
} from './utils/firebaseStorage';
import { testConnection } from './firebase';
import { getTodayDateString } from './utils/crypto';

// UI Components
import { Header } from './components/Header';
import { MonthFilter } from './components/MonthFilter';
import { PeriodAndYearlyStats } from './components/PeriodAndYearlyStats';
import { SalespersonTable } from './components/SalespersonTable';
import { TeacherTable } from './components/TeacherTable';
import { ProjectAndTypeTables } from './components/ProjectAndTypeTables';
import { DetailRecordsTable } from './components/DetailRecordsTable';
import { ImportModal } from './components/ImportModal';
import { BatchHistoryModal } from './components/BatchHistoryModal';
import { RuleModal } from './components/RuleModal';
import { SingleRecordModal } from './components/SingleRecordModal';
import {
  SetInitialPasswordModal,
  VerifyPasswordModal,
  SecuritySettingsModal,
} from './components/AuthModals';
import { ViewAccessGatekeeper } from './components/ViewAccessGatekeeper';
import { AlertTriangle, RefreshCw, FileSpreadsheet } from 'lucide-react';

export default function App() {
  const [data, setData] = useState<SystemData>(() => EMPTY_SYSTEM_DATA);
  const [loading, setLoading] = useState<boolean>(true);
  const [selectedMonths, setSelectedMonths] = useState<string[]>([]);
  const [cloudSyncState, setCloudSyncState] = useState<'synced' | 'syncing' | 'offline'>('synced');

  // Modals state
  const [isImportModalOpen, setIsImportModalOpen] = useState<boolean>(false);
  const [isSingleRecordModalOpen, setIsSingleRecordModalOpen] = useState<boolean>(false);
  const [isHistoryModalOpen, setIsHistoryModalOpen] = useState<boolean>(false);
  const [isRuleModalOpen, setIsRuleModalOpen] = useState<boolean>(false);
  const [isResetConfirmOpen, setIsResetConfirmOpen] = useState<boolean>(false);
  const [recordToEdit, setRecordToEdit] = useState<SalesRecord | null>(null);

  // Auth Modals & Session-based Verification State
  const [isSetPasswordModalOpen, setIsSetPasswordModalOpen] = useState<boolean>(false);
  const [isVerifyPasswordModalOpen, setIsVerifyPasswordModalOpen] = useState<boolean>(false);
  const [isSecuritySettingsModalOpen, setIsSecuritySettingsModalOpen] = useState<boolean>(false);
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);
  const [isManagerAuthenticated, setIsManagerAuthenticated] = useState<boolean>(() => {
    return sessionStorage.getItem('auth_role') === 'manager';
  });
  const [isViewAuthenticated, setIsViewAuthenticated] = useState<boolean>(() => {
    const role = sessionStorage.getItem('auth_role');
    return role === 'manager' || role === 'view';
  });

  // Guard protected sensitive actions
  const runWithAuth = async (action: () => void) => {
    if (isManagerAuthenticated) {
      action();
      return;
    }

    setPendingAction(() => action);
    setIsVerifyPasswordModalOpen(true);
  };

  const hasManualMonthSelectionRef = useRef<boolean>(false);

  const handleUserSelectMonths = useCallback((months: string[]) => {
    hasManualMonthSelectionRef.current = true;
    setSelectedMonths(months);
  }, []);

  const applyIncomingData = useCallback((incoming: SystemData, isLive: boolean) => {
    if (!incoming || !Array.isArray(incoming.records)) return;

    setData((prev) => {
      const prevTs = prev.lastImportTimestamp || 0;
      const nextTs = incoming.lastImportTimestamp || 0;
      const prevUp = new Date(prev.updatedAt || 0).getTime();
      const nextUp = new Date(incoming.updatedAt || 0).getTime();

      // Never replace newer in-memory cloud data with an older fallback snapshot
      if (
        prev.records.length > 0 &&
        !isLive &&
        (prevTs > nextTs || (prevTs === nextTs && prevUp > nextUp))
      ) {
        return prev;
      }
      return incoming;
    });

    setCloudSyncState(isLive ? 'synced' : 'offline');
    setLoading(false);

    const monthsSet = new Set<string>();
    incoming.records.forEach((r) => r.month && monthsSet.add(r.month));
    incoming.batches.forEach((b) => b.month && monthsSet.add(b.month));
    const monthArray = Array.from(monthsSet).sort().reverse();
    if (monthArray.length > 0) {
      setSelectedMonths((prev) => {
        if (!hasManualMonthSelectionRef.current || prev.length === 0) {
          return [monthArray[0]];
        }
        return prev;
      });
    }
  }, []);

  // Authoritative server/cloud data loader (Never uses stale localStorage!)
  const refreshServerData = useCallback(async () => {
    try {
      setCloudSyncState('syncing');
      const serverData = await apiFetchData();
      const source = getLastDataSource();
      const isLive = source === 'cloud' || source === 'server';
      applyIncomingData(serverData, isLive);
    } catch (err) {
      console.warn('Failed to fetch authoritative server data:', err);
      setCloudSyncState('offline');
      setLoading(false);
    }
  }, [applyIncomingData]);

  // Trigger authoritative cloud refresh immediately when unlocked / authenticated
  useEffect(() => {
    if (isViewAuthenticated || isManagerAuthenticated) {
      if (data.records.length === 0) {
        setLoading(true);
      }
      refreshServerData();
    }
  }, [isViewAuthenticated, isManagerAuthenticated, refreshServerData]);

  // Real-time Cloud Synchronization & Event listeners for tab switching
  useEffect(() => {
    testConnection();

    // 1. Immediately load fresh authoritative data from server/cloud
    refreshServerData();

    // 2. Tab switch listeners (switching between Google Chrome and Safari or returning to window)
    const handleWindowFocus = () => {
      refreshServerData();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshServerData();
      }
    };
    window.addEventListener('focus', handleWindowFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    // 3. Real-time broadcast listener (Server-Sent Events + Firestore + Mobile REST Poll)
    const unsubscribe = subscribeToCloudSystemData(
      (freshData) => {
        const source = getLastDataSource();
        const isLive = source === 'cloud' || source === 'server';
        applyIncomingData(freshData, isLive);
      },
      undefined,
      (err) => {
        console.warn('Real-time sync listener warning:', err);
      }
    );

    return () => {
      window.removeEventListener('focus', handleWindowFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      unsubscribe();
    };
  }, [refreshServerData, applyIncomingData]);

  // Available unique months list (e.g. ['2026-07', '2026-06'])
  const availableMonths = useMemo(() => {
    const set = new Set<string>();
    data.records.forEach((r) => {
      if (r.month) set.add(r.month);
    });
    data.batches.forEach((b) => {
      if (b.month) set.add(b.month);
    });
    return Array.from(set).sort().reverse();
  }, [data]);

  // Keep selectedMonths synced if empty
  useEffect(() => {
    if (selectedMonths.length === 0 && availableMonths.length > 0) {
      setSelectedMonths([availableMonths[0]]);
    }
  }, [availableMonths]);

  // Filtered records according to selected months
  const filteredRecords = useMemo(() => {
    if (selectedMonths.length === 0) return data.records;
    return data.records.filter((r) => selectedMonths.includes(r.month));
  }, [data.records, selectedMonths]);

  // Total performance sum
  const totalPerformance = useMemo(() => {
    return filteredRecords.reduce((sum, r) => sum + r.amount, 0);
  }, [filteredRecords]);

  // Summary tables calculation
  const salespersonSummaries = useMemo(() => {
    return generateSalespersonSummaries(
      data.records,
      data.configs,
      selectedMonths
    );
  }, [data.records, data.configs, selectedMonths]);

  const teacherSummaries = useMemo(() => {
    return generateTeacherSummaries(
      data.records,
      data.configs,
      selectedMonths
    );
  }, [data.records, data.configs, selectedMonths]);

  const projectSummaries = useMemo(() => {
    return generateProjectSummaries(data.records, selectedMonths);
  }, [data.records, selectedMonths]);

  const typeSummaries = useMemo(() => {
    return generateTypeSummaries(
      data.records,
      data.configs,
      selectedMonths
    );
  }, [data.records, data.configs, selectedMonths]);

  // Action: Confirm Import (Direct atomic import to server)
  const handleConfirmImport = async (
    month: string,
    fileName: string,
    records: SalesRecord[]
  ) => {
    sessionStorage.setItem('auth_role', 'manager');
    setIsManagerAuthenticated(true);
    setIsViewAuthenticated(true);
    const resData = await apiImportData(month, fileName, records);
    setData(resData);

    const importedMonths = Array.from(new Set(records.map((r) => r.month))).filter(Boolean).sort().reverse();
    if (importedMonths.length > 0) {
      setSelectedMonths([importedMonths[0]]);
    } else if (month) {
      setSelectedMonths([month]);
    }
  };

  // Action: Delete Batch (Direct atomic delete on server)
  const handleDeleteBatch = async (batchId: string) => {
    const resData = await apiDeleteBatch(batchId);
    setData(resData);
  };

  // Action: Update Single Record (Direct atomic update on server)
  const handleUpdateRecord = async (updatedRecord: SalesRecord) => {
    const resData = await apiUpdateRecord(updatedRecord);
    setData(resData);
  };

  // Action: Delete Single Record (Direct atomic delete on server)
  const handleDeleteRecord = async (recordId: string) => {
    const resData = await apiDeleteRecord(recordId);
    setData(resData);
  };

  // Action: Update Salesperson Role & Custom New Rate (Direct atomic update on server)
  const handleUpdateRole = async (
    salesperson: string,
    role: SalespersonRole,
    customNewRate?: number | null
  ) => {
    const resData = await apiUpdateConfig({
      salesperson,
      role,
      customNewRate,
    });
    setData(resData);
  };

  // Action: Update Salesperson Other Amount (Direct atomic update on server)
  const handleUpdateOtherAmount = async (
    salesperson: string,
    amount: number
  ) => {
    const monthStr = selectedMonths[0] || '2026-07';
    const resData = await apiUpdateConfig({
      salesperson,
      month: monthStr,
      otherAmount: amount,
    });
    setData(resData);
  };

  // Auth Handlers (Direct atomic updates on server)
  const handleSetPassword = async (pwdHash: string) => {
    const resData = await apiSetPassword(pwdHash);
    setData(resData);

    sessionStorage.setItem('auth_role', 'manager');
    setIsManagerAuthenticated(true);
    setIsViewAuthenticated(true);

    if (pendingAction) {
      pendingAction();
      setPendingAction(null);
    }
  };

  const handleVerifySuccess = () => {
    sessionStorage.setItem('auth_role', 'manager');
    setIsManagerAuthenticated(true);
    setIsViewAuthenticated(true);

    if (pendingAction) {
      pendingAction();
      setPendingAction(null);
    }
  };

  const handleDemoteToView = () => {
    sessionStorage.setItem('auth_role', 'view');
    setIsManagerAuthenticated(false);
  };

  const handleChangePassword = async (newPwdHash: string) => {
    const resData = await apiSetPassword(newPwdHash);
    setData(resData);

    sessionStorage.setItem('auth_role', 'manager');
    setIsManagerAuthenticated(true);
    setIsViewAuthenticated(true);
  };

  const handleChangeViewPassword = async (newViewPasswordHash: string, enabled: boolean) => {
    const resData = await apiSetViewPassword(newViewPasswordHash, enabled);
    setData(resData);
  };

  // Action: Download Sample Template
  const handleDownloadSample = () => {
    try {
      generateAndDownloadSampleExcel();
    } catch (err) {
      window.open('/api/sample-excel', '_blank');
    }
  };

  // Action: Export Excel
  const handleExportExcel = () => {
    const monthLabel =
      selectedMonths.length === 1
        ? selectedMonths[0]
        : selectedMonths.length > 1
        ? `${selectedMonths[selectedMonths.length - 1]}至${selectedMonths[0]}`
        : '全部月份';

    const filename = `培训学校提成与奖金统计表_${monthLabel}.xlsx`;

    exportExcelWorkbook(
      filteredRecords,
      data.configs,
      salespersonSummaries,
      teacherSummaries,
      projectSummaries,
      typeSummaries,
      filename
    );
  };

  // Action: Reset Data (Direct atomic reset on server)
  const handleResetData = async () => {
    const resData = await apiResetData();
    setData(resData);
    setSelectedMonths([]);
    setIsResetConfirmOpen(false);
  };

  // Unique lists for autocompletion
  const existingSalespersons = useMemo(() => {
    const set = new Set<string>();
    data.records.forEach((r) => r.salesperson && set.add(r.salesperson.trim()));
    Object.keys(data.configs).forEach((sp) => sp && set.add(sp.trim()));
    return Array.from(set).sort();
  }, [data.records, data.configs]);

  const existingTeachers = useMemo(() => {
    const set = new Set<string>();
    data.records.forEach((r) => r.teacher && set.add(r.teacher.trim()));
    return Array.from(set).sort();
  }, [data.records]);

  const existingProjects = useMemo(() => {
    const set = new Set<string>();
    data.records.forEach((r) => r.project && set.add(r.project.trim()));
    return Array.from(set).sort();
  }, [data.records]);

  const handleViewSuccess = useCallback(() => {
    sessionStorage.setItem('auth_role', 'view');
    setIsViewAuthenticated(true);
    setIsManagerAuthenticated(false);
    refreshServerData();
  }, []);

  const handleManagerSuccess = useCallback(() => {
    sessionStorage.setItem('auth_role', 'manager');
    setIsViewAuthenticated(true);
    setIsManagerAuthenticated(true);
    refreshServerData();
  }, []);

  const handleDataLoaded = useCallback((freshData: SystemData) => {
    const source = getLastDataSource();
    const isLive = source === 'cloud' || source === 'server';
    applyIncomingData(freshData, isLive);
  }, [applyIncomingData]);

  // View Access Gatekeeper: If device is not yet authenticated for browsing or management
  if (!isViewAuthenticated && !isManagerAuthenticated) {
    return (
      <ViewAccessGatekeeper
        currentViewPasswordHash={data.viewPasswordHash}
        currentManagerPasswordHash={data.passwordHash}
        onViewSuccess={handleViewSuccess}
        onManagerSuccess={handleManagerSuccess}
        onDataLoaded={handleDataLoaded}
      />
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-800 font-sans antialiased flex flex-col">
      {/* App Header */}
      <Header
        onOpenImportModal={() => runWithAuth(() => setIsImportModalOpen(true))}
        onOpenSingleRecordModal={() =>
          runWithAuth(() => {
            setRecordToEdit(null);
            setIsSingleRecordModalOpen(true);
          })
        }
        onOpenBatchHistory={() => setIsHistoryModalOpen(true)}
        onDownloadSample={() => runWithAuth(handleDownloadSample)}
        onExportExcel={() => runWithAuth(handleExportExcel)}
        onResetData={() => runWithAuth(() => setIsResetConfirmOpen(true))}
        onOpenChangePasswordModal={() => runWithAuth(() => setIsSecuritySettingsModalOpen(true))}
        onPromoteToManager={() => runWithAuth(() => {})}
        onDemoteToView={handleDemoteToView}
        isManagerAuthenticated={isManagerAuthenticated}
        isViewAuthenticated={isViewAuthenticated}
        hasPassword={!!data.passwordHash}
        hasViewPassword={!!data.viewPasswordHash}
        cloudSyncState={cloudSyncState}
        onRefreshData={refreshServerData}
        batchCount={data.batches.length}
        recordCount={filteredRecords.length}
        lastImportTime={data.lastImportTime}
      />

      {/* Month Filter & Controls */}
      <MonthFilter
        availableMonths={availableMonths}
        selectedMonths={selectedMonths}
        onSelectMonths={handleUserSelectMonths}
        recordCount={filteredRecords.length}
        totalPerformance={totalPerformance}
        onShowRuleModal={() => setIsRuleModalOpen(true)}
      />

      {/* Main Content Area */}
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6 flex-1 w-full">
        {cloudSyncState === 'offline' && data.records.length > 0 && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs text-amber-900">
            <div className="flex items-start sm:items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5 sm:mt-0" />
              <span>
                当前未能连接至实时云端数据库，展示的是本地/离线静态快照数据（可能非最新）。请检查网络连接后点击右侧重试。
              </span>
            </div>
            <button
              type="button"
              onClick={refreshServerData}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-amber-900 bg-amber-100 hover:bg-amber-200 border border-amber-300 rounded-lg transition-colors cursor-pointer shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>重试连接云端</span>
            </button>
          </div>
        )}
        {loading && data.records.length === 0 ? (
          <div className="py-24 flex flex-col items-center justify-center text-center">
            <div className="w-9 h-9 border-3 border-[#8C8C70]/30 border-t-[#8C8C70] rounded-full animate-spin mb-4" />
            <div className="text-sm font-semibold text-[#5A5A40]">正在同步云端销售与提成数据...</div>
            <div className="text-xs text-[#8A8A70] mt-1.5">首次访问或移动端长连接连接中，请稍候</div>
          </div>
        ) : !loading && data.records.length === 0 ? (
          <div className="py-16 bg-white border border-[#E8E6DF] rounded-2xl p-8 text-center max-w-lg mx-auto shadow-sm my-6">
            <div className="w-12 h-12 rounded-xl bg-[#FAF9F5] border border-[#E8E6DF] flex items-center justify-center mx-auto text-[#8C8C70] mb-3.5">
              <FileSpreadsheet className="w-6 h-6" />
            </div>
            <h3 className="text-base font-bold text-[#4A4A38]">暂无销售数据</h3>
            <p className="text-xs text-[#8A8A70] mt-1.5 mb-5 leading-relaxed">
              云端尚未加载完成或无销售记录。您可以点击下方按钮重新同步云端，或导入新的销售Excel表格。
            </p>
            <div className="flex items-center justify-center gap-3">
              <button
                type="button"
                onClick={refreshServerData}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-[#5A5A40] bg-[#FAF9F5] border border-[#E8E6DF] hover:bg-[#F0EFEA] rounded-xl transition-all cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>刷新云端数据</span>
              </button>
              {isManagerAuthenticated && (
                <button
                  type="button"
                  onClick={() => setIsImportModalOpen(true)}
                  className="px-4 py-2 text-xs font-semibold text-white bg-[#8C8C70] hover:bg-[#7A7A60] rounded-xl transition-all cursor-pointer shadow-xs"
                >
                  导入销售表格
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            {/* 1. 销售人员提成与奖金汇总表 */}
            <SalespersonTable
              summaries={salespersonSummaries}
              configs={data.configs}
              onUpdateRole={(sp, role, customRate) => runWithAuth(() => handleUpdateRole(sp, role, customRate))}
              onUpdateOtherAmount={(sp, amt) =>
                runWithAuth(() => handleUpdateOtherAmount(sp, amt))
              }
              selectedMonth={selectedMonths[0] || ''}
              isManagerAuthenticated={isManagerAuthenticated}
            />

            {/* 2. 老师提成合计表 */}
            <TeacherTable summaries={teacherSummaries} />

            {/* 3. 按类型与按项目销量统计 */}
            <ProjectAndTypeTables
              projectSummaries={projectSummaries}
              typeSummaries={typeSummaries}
            />

            {/* 4. 销售记录明细表 */}
            <DetailRecordsTable
              records={filteredRecords}
              salespersonConfigs={data.configs}
              onEditRecord={(record) =>
                runWithAuth(() => {
                  setRecordToEdit(record);
                  setIsSingleRecordModalOpen(true);
                })
              }
              onDeleteRecord={(id) => runWithAuth(() => handleDeleteRecord(id))}
              isManagerAuthenticated={isManagerAuthenticated}
            />

            {/* 5. 多维业绩与提成统计概览 (按年份、近一年、近半年、近三个月) - 含柱状图与扇形图 */}
            <PeriodAndYearlyStats
              records={data.records}
              configs={data.configs}
              availableMonths={availableMonths}
              selectedMonths={selectedMonths}
              onSelectMonths={handleUserSelectMonths}
            />
          </>
        )}
      </main>

      {/* Footer */}
      <footer className="bg-white border-t border-slate-200 py-4 px-4 text-center text-xs text-slate-400">
        培训学校提成与奖金统计系统 • 支持多设备访问、Excel在线解析与离线备份
      </footer>

      {/* Modals */}
      <ImportModal
        isOpen={isImportModalOpen}
        onClose={() => setIsImportModalOpen(false)}
        onConfirmImport={handleConfirmImport}
      />

      <SingleRecordModal
        isOpen={isSingleRecordModalOpen}
        onClose={() => {
          setIsSingleRecordModalOpen(false);
          setRecordToEdit(null);
        }}
        onAddRecord={handleConfirmImport}
        onUpdateRecord={handleUpdateRecord}
        recordToEdit={recordToEdit}
        existingSalespersons={existingSalespersons}
        existingTeachers={existingTeachers}
        existingProjects={existingProjects}
      />

      <BatchHistoryModal
        isOpen={isHistoryModalOpen}
        onClose={() => setIsHistoryModalOpen(false)}
        batches={data.batches}
        onDeleteBatch={(batchId) => runWithAuth(() => handleDeleteBatch(batchId))}
        isManagerAuthenticated={isManagerAuthenticated}
      />

      <RuleModal
        isOpen={isRuleModalOpen}
        onClose={() => setIsRuleModalOpen(false)}
      />

      {/* Auth Modals */}
      <SetInitialPasswordModal
        isOpen={isSetPasswordModalOpen}
        onClose={() => {
          setIsSetPasswordModalOpen(false);
          setPendingAction(null);
        }}
        onSetPassword={handleSetPassword}
      />

      <VerifyPasswordModal
        isOpen={isVerifyPasswordModalOpen}
        onClose={() => {
          setIsVerifyPasswordModalOpen(false);
          setPendingAction(null);
        }}
        currentPasswordHash={data.passwordHash || ''}
        onSuccess={handleVerifySuccess}
        onOpenChangePassword={() => setIsSecuritySettingsModalOpen(true)}
      />

      <SecuritySettingsModal
        isOpen={isSecuritySettingsModalOpen}
        onClose={() => setIsSecuritySettingsModalOpen(false)}
        isManagerAuthenticated={isManagerAuthenticated}
        onChangeAdminPassword={handleChangePassword}
        onChangeViewPassword={handleChangeViewPassword}
        currentViewPasswordHash={data.viewPasswordHash}
        hasCustomViewPassword={!!data.viewPasswordHash}
      />

      {/* System Reset Modal */}
      {isResetConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs">
          <div className="bg-white rounded-2xl border border-[#E8E6DF] shadow-xl max-w-md w-full p-6 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center gap-3 text-red-600 mb-3">
              <div className="w-10 h-10 rounded-full bg-red-50 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5 text-red-600" />
              </div>
              <div>
                <h3 className="text-base font-bold text-[#4A4A40]">重置系统数据警告</h3>
                <p className="text-xs text-[#8A8A70]">此操作将清空所有销售记录与历史导入数据</p>
              </div>
            </div>

            <div className="my-4 p-3 bg-red-50/70 border border-red-200 rounded-xl text-xs text-red-800 leading-relaxed">
              您确定要清空系统数据吗？清空后所有已录入和导入的销售数据、批次记录以及规则配置将全部重置，建议在重置前先导出Excel备份！
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E8E6DF]">
              <button
                onClick={() => setIsResetConfirmOpen(false)}
                className="px-4 py-2 text-xs font-medium text-[#5A5A40] bg-[#F5F2EB] hover:bg-[#E8E6DF] rounded-lg transition-colors border border-[#E8E6DF] cursor-pointer"
              >
                取消
              </button>
              <button
                onClick={handleResetData}
                className="px-4 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors shadow-2xs cursor-pointer"
              >
                确认重置
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
