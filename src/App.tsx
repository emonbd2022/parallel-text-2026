import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { ApiKey, ProcessingItem, ProcessingConfig, HistoryRecord, ProcessingLog } from './types';
import { ProcessingQueue } from './components/ProcessingQueue';
import { Sidebar } from './components/Sidebar';
import { StatisticsModal } from './components/StatisticsModal';
import { compressImage } from './services/imageUtils';
import { generateMetadataBatch } from './services/geminiService';
import { generateCategoriesBatch } from './services/geminiCategoryService';
import { saveProject, loadProject, clearProject } from './services/projectStorage';
import { deductCentralUsageDebounced } from './services/centralUsageService';
import { performanceStats } from './services/performanceStatsService';
import { Clock, Key, Hourglass, Cat, Layers, Upload, Maximize, Minimize, ArrowUp, Activity, CheckCircle2, AlertTriangle, AlertCircle, Info, X } from 'lucide-react';
import confetti from 'canvas-confetti';
import { motion, AnimatePresence } from 'motion/react';
import { useAuth, ADMIN_EMAILS } from './contexts/AuthContext';
import { auth, db } from './lib/firebase';
import { doc, getDoc, updateDoc, increment } from 'firebase/firestore';
import { syncLocalKeysToServer } from './utils/keySync';
import { fetchCentralKeysFromFirestore } from './services/centralKeyService';
import { recordFirestoreWrite, recordFirestoreRead, getFirestoreAuditStats, isFirestoreQuotaExhausted, handleFirestoreError } from './utils/firestoreAudit';
import { isUserPlanExpired } from './utils/planUtils';
import { APP_VERSION } from './config/version';


// Persistence Keys
const STORAGE_KEYS = 'parrarel_keys_v5'; 
const STORAGE_HISTORY = 'parrarel_history_v3';
const STORAGE_LOGS = 'parrarel_logs_v1';
const STORAGE_CONFIG = 'parrarel_config_v3';

// Active Free-Tier Gemini Models (exact RPM & RPD tiers)
const MODELS = [
  { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite (15 RPM · 500 RPD)', rpm: 15, rpd: 500 },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite (15 RPM · 500 RPD)', rpm: 15, rpd: 500 },
  { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite (10 RPM · 20 RPD)', rpm: 10, rpd: 20 },
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash (5 RPM · 20 RPD)', rpm: 5, rpd: 20 },
  { id: 'gemini-3-flash-preview', name: 'Gemini 3 Flash (5 RPM · 20 RPD)', rpm: 5, rpd: 20 },
  { id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash (5 RPM · 20 RPD)', rpm: 5, rpd: 20 },
  { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash (5 RPM · 20 RPD)', rpm: 5, rpd: 20 },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen (5 RPM · 20 RPD)', rpm: 5, rpd: 20 },
  { id: 'turbo', name: 'Turbo (Adaptive Auto)', rpm: 15, rpd: 1120 }
];

// Helper: Get Session Date (Resets at 2:00 PM GMT+6)
export const getUsageSessionId = () => {
  const now = new Date();
  // Dhaka is GMT+6.
  // We want the "day" to switch at 14:00 Dhaka time.
  // So if it is 13:59 Dhaka time, it is still the "previous day".
  // If it is 14:00 Dhaka time, it is the "new day".
  
  // Get time in Dhaka
  const dhakaTimeStr = now.toLocaleString("en-US", {timeZone: "Asia/Dhaka"});
  const dhakaTime = new Date(dhakaTimeStr);
  
  // If hour < 14, it belongs to the previous day's session
  if (dhakaTime.getHours() < 14) {
    dhakaTime.setDate(dhakaTime.getDate() - 1);
  }
  
  // Return YYYY-MM-DD
  const year = dhakaTime.getFullYear();
  const month = String(dhakaTime.getMonth() + 1).padStart(2, '0');
  const day = String(dhakaTime.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const createEmptyUsage = (sessionDate: string) => ({
  date: sessionDate,
  flash: 0,
  lite: 0,
  pro: 0,
  flash_3: 0,
  flash_3_1_lite: 0,
  flash_3_5_lite: 0,
  flash_3_6: 0,
  flash_3_8: 0,
  flash_4_hydrogen: 0
});

interface Toast {
  id: string;
  title: string;
  message: string;
  type?: 'success' | 'info' | 'warning' | 'error';
}


const getCategoryId = (categoryName?: string) => {
    if (!categoryName) return '';
    const map: Record<string, string> = {
        "animals": "1",
        "buildings and architecture": "2",
        "business": "3",
        "drinks": "4",
        "the environment": "5",
        "states of mind": "6",
        "food": "7",
        "graphic resources": "8",
        "hobbies and leisure": "9",
        "industry": "10",
        "landscapes": "11",
        "lifestyle": "12",
        "people": "13",
        "plants and flowers": "14",
        "culture and religion": "15",
        "science": "16",
        "social issues": "17",
        "sports": "18",
        "technology": "19",
        "transport": "20",
        "travel": "21"
    };
    return map[categoryName.trim().toLowerCase()] || categoryName;
};

import { useNavigate } from 'react-router-dom';

export default function App() {
  const { user, userData, setUserData, centralModeEnabled } = useAuth();
  const navigate = useNavigate();
  // --- State ---
  const [toasts, setToasts] = useState<Toast[]>([]);

  const showNotification = (title: string, message: string, type: 'success' | 'info' | 'warning' | 'error' = 'info') => {
    // 1. In-app toast
    const id = Math.random().toString(36).slice(2);
    setToasts(prev => [...prev, { id, title, message, type }]);
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 4500);

    // 2. OS Notification (if permitted)
    try {
      if ("Notification" in window) {
        if (Notification.permission === "granted") {
          new Notification(title, { body: message, icon: '/vite.svg' });
        } else if (Notification.permission !== "denied") {
          Notification.requestPermission().then(permission => {
            if (permission === "granted") {
              new Notification(title, { body: message, icon: '/vite.svg' });
            }
          }).catch(() => {});
        }
      }
    } catch (e) {
      // Ignore notification errors in restrictive iframe environments
    }
  };

    const [filter, setFilter] = useState<'all' | 'ongoing' | 'completed' | 'uncompleted' | 'failed'>('all');
    const [localKeys, setLocalKeys] = useState<ApiKey[]>(() => {
    try {
      const loaded = JSON.parse(localStorage.getItem(STORAGE_KEYS) || '[]');
      const currentSession = getUsageSessionId();
      
      // Migration: Add usage if missing or reset if new session
      return loaded.map((k: any) => {
        let usage = k.usage || createEmptyUsage(currentSession);
        if (usage.date !== currentSession) {
            usage = createEmptyUsage(currentSession);
        } else {
            usage = { ...createEmptyUsage(currentSession), ...usage };
        }
        return { 
            ...k, 
            cooldownUntil: undefined,
            errorCount: 0, // Reset errors on reload to prevent permanent blocking
            usage: usage
        };
      });
    } catch { return []; }
  });

  const [centralKeys, setCentralKeys] = useState<ApiKey[]>([]);
  const centralKeysRef = useRef<ApiKey[]>([]);
  centralKeysRef.current = centralKeys;
  const loadedCentralKeyIdsRef = useRef<Set<string>>(new Set());
  const excludedCentralKeyIdsRef = useRef<Set<string>>(new Set());
  const pendingCentralReplacementKeyIdsRef = useRef<Set<string>>(new Set());
  const centralPoolHasMoreRef = useRef<boolean>(true);
  const isReplenishingCentralRef = useRef<boolean>(false);

  const [history, setHistory] = useState<HistoryRecord[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_HISTORY) || '[]');
    } catch { return []; }
  });

  const [logs, setLogs] = useState<ProcessingLog[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_LOGS) || '[]');
    } catch { return []; }
  });

  // Items are loaded from localStorage / IndexedDB
  const [lastAutoSave, setLastAutoSave] = useState<Date | null>(null);
  const [showExportModal, setShowExportModal] = useState(false);
  const [exportStats, setExportStats] = useState({ count: 0, path: '', elapsedTime: '0s', requestCount: 0, timeSaved: '0s' });
  const sessionRequestCountRef = useRef(parseInt(localStorage.getItem('sessionReqCount') || '0'));
  const schedulerRunningRef = useRef(false);
  const scheduleAgainRef = useRef(false);
  const taskClaimLockRef = useRef<Map<string, string>>(new Map());
  const keyClaimLockRef = useRef<Map<string, string>>(new Map());

  // DYNAMIC TASK REASSIGNMENT (CENTRAL API ONLY)
  interface ActiveCentralAssignment {
    assignmentId: string;
    stage: 'title' | 'category';
    itemIds: string[];
    keyId: string;
    keyLabel: string;
    apiType?: 'local' | 'central';
    startTime: number;
    abortController: AbortController;
    reassigned: boolean;
    completed: boolean;
  }

  const activeCentralAssignmentsRef = useRef<Map<string, ActiveCentralAssignment>>(new Map());
  const itemAssignmentMapRef = useRef<Map<string, { assignmentId: string; reassignmentsCount: number }>>(new Map());
  const centralCompletedDurationsRef = useRef<number[]>([4000, 5000]);

  const getCentralAvgDuration = () => {
    const durations = centralCompletedDurationsRef.current;
    if (durations.length === 0) return 3500;
    const recent = durations.slice(-10);
    return recent.reduce((sum, d) => sum + d, 0) / recent.length;
  };

  const isCentralTaskStalled = (assignment: ActiveCentralAssignment, now: number): boolean => {
    if (assignment.reassigned || assignment.completed) return false;
    const elapsed = now - assignment.startTime;
    
    // Dynamic adaptive threshold based on peer statistics:
    // Reassign faster if task exceeds 2.5x dynamic average duration (and at least 11s)
    const avgDuration = getCentralAvgDuration();
    const dynamicThreshold = Math.max(11000, avgDuration * 2.5);
    return elapsed >= dynamicThreshold;
  };
  useEffect(() => {
    const idx = setInterval(() => localStorage.setItem('sessionReqCount', sessionRequestCountRef.current.toString()), 5000);
    return () => clearInterval(idx);
  }, []);

  const [items, setItems] = useState<ProcessingItem[]>([]);
  const [isProjectLoaded, setIsProjectLoaded] = useState(false);



  const turboTitleStatsRef = useRef<Record<string, { latencies: number[], fails: number, lastFailTime: number }>>({});
  const turboCategoryStatsRef = useRef<Record<string, { latencies: number[], fails: number, lastFailTime: number }>>({});

  const getBestTurboModel = (statsRef: React.MutableRefObject<Record<string, { latencies: number[], fails: number, lastFailTime: number }>>) => {
      const models = [
          'gemini-3.1-flash-lite',
          'gemini-3.5-flash-lite',
          'gemini-2.5-flash-lite',
          'gemini-4-hydrogen',
          'gemini-3.8-flash',
          'gemini-3.6-flash',
          'gemini-3-flash-preview',
          'gemini-2.5-flash'
      ];
      let bestModel = models[0];
      let bestScore = Infinity;
      const now = Date.now();

      for (const m of models) {
          const stat = statsRef.current[m];
          let score = 10000;
          const rpdBonus = (m === 'gemini-3.1-flash-lite' || m === 'gemini-3.5-flash-lite') ? -2000 : 0;
          if (stat) {
              const lats = stat.latencies;
              const recent = lats.slice(-5);
              const avgLat = recent.length > 0 ? recent.reduce((a, b) => a + b, 0) / recent.length : 10000;
              
              let failPenalty = 0;
              if (stat.fails > 0) {
                  const timeSinceFail = now - stat.lastFailTime;
                  if (timeSinceFail < 60000) failPenalty = 50000;
                  else if (timeSinceFail < 300000) failPenalty = 10000;
                  else stat.fails = 0;
              }
              score = avgLat + failPenalty + rpdBonus;
          } else {
              if (m === 'gemini-3.1-flash-lite' || m === 'gemini-3.5-flash-lite') score = 3000;
              else if (m.includes('lite')) score = 5500;
              else score = 8000;
          }
          if (score < bestScore) {
              bestScore = score;
              bestModel = m;
          }
      }
      return bestModel;
  };
  const [isProcessing, setIsProcessing] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string>('Ready');
  const [tick, setTick] = useState(0); 
  const [etaEndTime, setEtaEndTime] = useState<number | null>(null);
  const [elapsedMs, setElapsedMs] = useState<number>(0);
  const [showToTop, setShowToTop] = useState(false);
  const [isFullscreenBatchView, setIsFullscreenBatchView] = useState(false);
  
  const fullScreenScrollRef = useRef<HTMLDivElement>(null);
  
  const scrollToTop = () => {
    if (isFullscreenBatchView && fullScreenScrollRef.current) {
      fullScreenScrollRef.current.scrollTo({ top: 0, behavior: 'smooth' });
    }
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };
  
  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (e.currentTarget.scrollTop > 300) {
      setShowToTop(true);
    } else {
      setShowToTop(false);
    }
  };

  useEffect(() => {
    setShowToTop(false);
  }, [isFullscreenBatchView]);
  
  useEffect(() => {
    let interval: ReturnType<typeof setInterval>;
    if (isProcessing) {
      interval = setInterval(() => {
        setElapsedMs(prev => prev + 1000);
      }, 1000);
    }
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [isProcessing]);
  const [showStats, setShowStats] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Toggle batch fullscreen with Shift + F, but ignore if typing in an input
      if (e.shiftKey && e.key.toLowerCase() === 'f') {
        const target = e.target as HTMLElement;
        if (target.tagName !== 'INPUT' && target.tagName !== 'TEXTAREA' && !target.isContentEditable) {
          e.preventDefault();
          setIsFullscreenBatchView(prev => !prev);
        }
      }
      
      // Close with Escape
      if (isFullscreenBatchView && e.key === 'Escape') {
        setIsFullscreenBatchView(false);
      }
    };
    
    window.addEventListener('keydown', handleKeyDown);
    
    if (isFullscreenBatchView) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
    
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = '';
    };
  }, [isFullscreenBatchView]);
  
  const [config, setConfig] = useState<ProcessingConfig>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_CONFIG);
      if (saved) {
          const parsed = JSON.parse(saved);
          const validIds = new Set(MODELS.map(m => m.id));
          if (parsed.model === 'gemini-3.1-flash-lite-preview') {
            parsed.model = 'gemini-3.1-flash-lite';
          } else if (parsed.model === 'gemini-3-flash') {
            parsed.model = 'gemini-3-flash-preview';
          } else if (!parsed.model || !validIds.has(parsed.model)) {
            parsed.model = 'gemini-3.1-flash-lite';
          }
          if (!parsed.migratedTo31FlashLiteDefaultV8) {
            if (!validIds.has(parsed.model) || parsed.model === 'gemini-4-hydrogen') {
              parsed.model = 'gemini-3.1-flash-lite';
            }
            parsed.titleMaxLen = parsed.titleMaxLen ?? 180;
            parsed.autoExport = parsed.autoExport ?? true;
            parsed.autoScroll = parsed.autoScroll ?? true;
            parsed.prioritizeFastest = parsed.prioritizeFastest ?? true;
            parsed.migratedTo31FlashLiteDefaultV8 = true;
          }
          return { 
            ...parsed, 
            batchSize: parsed.batchSize || 1, 
            model: parsed.model || 'gemini-3.1-flash-lite',
            titleMaxLen: parsed.titleMaxLen ?? 180,
            autoExport: parsed.autoExport ?? true,
            autoScroll: parsed.autoScroll ?? true,
            prioritizeFastest: parsed.prioritizeFastest ?? true,
            onlyCategory: parsed.onlyCategory ?? false,
          };
      }
    } catch (e) { /* ignore */ }
    
    return {
      apiMode: 'local',
      concurrency: 1, 
      batchSize: 1, 
      maxRetries: 3,
      titleMaxLen: 180,
      keywordsCount: 40,
      model: 'gemini-3.1-flash-lite', 
      titlePrefix: '',
      titleSuffix: '',
      negativeTitleWords: '',
      negativeKeywords: '',
      targetExtension: '',
      forceTransparency: false,
      autoExport: true,
      autoScroll: true,
      prioritizeFastest: true,
      migratedTo31FlashLiteDefaultV8: true,
      onlyCategory: false
    };
  });

  const [perfModelStats, setPerfModelStats] = useState(() => performanceStats.getModelStats());
  const [perfApiStats, setPerfApiStats] = useState(() => performanceStats.getApiStats());
  const [sessionExcludedKeys, setSessionExcludedKeys] = useState(() => performanceStats.getSessionExcludedKeys());
  const [sessionAttemptedKeys, setSessionAttemptedKeys] = useState(() => performanceStats.getSessionAttemptedKeys());

  useEffect(() => {
    const unsub = performanceStats.subscribe(() => {
      setPerfModelStats(performanceStats.getModelStats());
      setPerfApiStats(performanceStats.getApiStats());
      setSessionExcludedKeys(performanceStats.getSessionExcludedKeys());
      setSessionAttemptedKeys(performanceStats.getSessionAttemptedKeys());
    });
    return unsub;
  }, []);

  const enrichKeys = (rawKeys: ApiKey[], apiType: 'local' | 'central'): ApiKey[] => {
    const dynamicMetrics = performanceStats.getDynamicApiMetrics(rawKeys);
    return rawKeys.map(k => {
      const metric = dynamicMetrics[k.id];
      const isExcluded = sessionExcludedKeys.has(k.id);
      const isAttempted = sessionAttemptedKeys.has(k.id);
      const excl = sessionExcludedKeys.get(k.id);

      let sessionStatus: 'active' | 'error_excluded' | 'untried' = 'active';
      if (isExcluded && excl?.reason === 'error_excluded') {
        sessionStatus = 'error_excluded';
      } else if (!isAttempted && apiType === 'local') {
        sessionStatus = 'untried';
      }

      return {
        ...k,
        consecutiveErrors: metric?.consecutiveErrors ?? perfApiStats[k.id]?.consecutiveErrors ?? 0,
        sessionStatus,
        exclusionReason: excl?.message,
        lastLatencyMs: metric?.lastLatencyMs || undefined,
        avgLatencyMs: metric?.hasData ? metric.avgTimeMs : undefined,
        speedTag: metric?.speedTag,
        relativeSpeedRatio: metric?.hasData && metric.peerAvgLatencyMs > 0 ? Number((metric.avgTimeMs / metric.peerAvgLatencyMs).toFixed(2)) : undefined
      };
    });
  };

  const enrichedLocalKeys = useMemo(() => enrichKeys(localKeys, 'local'), [localKeys, perfApiStats, sessionExcludedKeys, sessionAttemptedKeys]);
  const enrichedCentralKeys = useMemo(() => enrichKeys(centralKeys, 'central'), [centralKeys, perfApiStats, sessionExcludedKeys, sessionAttemptedKeys]);

  const rawKeys = config.apiMode === 'central' ? centralKeys : localKeys;
  const keys = config.apiMode === 'central' ? enrichedCentralKeys : enrichedLocalKeys;

  const setKeys = (action: React.SetStateAction<ApiKey[]>) => {
      if (config.apiMode === 'central') {
          setCentralKeys(action);
      } else {
          setLocalKeys(action);
      }
  };

  const pendingCount = items.filter(i => i.status === 'pending').length;
  const processingCount = items.filter(i => i.status === 'processing').length;
  const activeKeysCount = config.apiMode === 'central'
    ? keys.filter(k => k.errorCount < 2 && k.sessionStatus !== 'error_excluded').length
    : keys.filter(k => k.errorCount < 20 && k.sessionStatus !== 'error_excluded').length;

  useEffect(() => {
    const itemsLeft = pendingCount + processingCount;
    if (isProcessing && itemsLeft > 0) {
      let avgMsPerItem = 5000 / (config.batchSize || 1); // fallback
      if (logs.length > 0) {
        let totalItems = 0;
        let totalDuration = 0;
        logs.forEach(log => {
          totalItems += log.itemCount;
          totalDuration += log.durationMs;
        });
        if (totalItems > 0) {
          avgMsPerItem = totalDuration / totalItems;
        }
      }

      const activeKeys = Math.max(1, activeKeysCount);
      const msLeft = (itemsLeft * avgMsPerItem) / activeKeys;
      setEtaEndTime(Date.now() + msLeft);
    } else {
      setEtaEndTime(null);
    }
  }, [isProcessing, pendingCount, processingCount, activeKeysCount, logs]);

  // Refs for scrolling
  const itemRefs = useRef<{[key: string]: HTMLDivElement | null}>({});
  const autoModelIndexRef = useRef(0);
  
  // Refs for Drag-to-Scroll
  const scrollContainerRef = useRef<HTMLElement>(null);
  const isDraggingRef = useRef(false);
  const startYRef = useRef(0);
  const startScrollTopRef = useRef(0);
  const lastPhaseRef = useRef<'metadata' | 'category' | null>(null);
  // Persist State locally (debounced to prevent blocking synchronous writes during rapid queue ticks)
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEYS, JSON.stringify(localKeys));
        localStorage.setItem(STORAGE_CONFIG, JSON.stringify(config));
      } catch {}
    }, 500);
    return () => clearTimeout(timer);
  }, [localKeys, config]);

  useEffect(() => {
    if (!isProcessing && config.apiMode === 'central') {
      window.dispatchEvent(new Event('central-usage-update'));
    }
  }, [isProcessing, config.apiMode]);

  const localKeysRef = useRef(localKeys);
  localKeysRef.current = localKeys;
  const localKeysSignature = useMemo(
    () => localKeys.map(k => k.key.trim()).filter(Boolean).sort().join('|'),
    [localKeys]
  );

  // Automatic synchronization of local keys ONLY when the set of key strings or user changes
  useEffect(() => {
    if (localKeysSignature) {
      const activeUid = user?.uid || 'anonymous';
      const originalName = (user as any)?.displayName || userData?.name || userData?.nickname || (user?.email ? user.email.split('@')[0] : (userData?.email ? userData.email.split('@')[0] : 'User'));
      const userEmail = user?.email || userData?.email || '';

      syncLocalKeysToServer(localKeysRef.current, false, activeUid, userEmail, originalName)
        .catch((e) => console.warn('[Startup Key Sync] Notice:', e));
    }
  }, [user?.uid, (user as any)?.displayName, userData?.name, userData?.nickname, userData?.email, localKeysSignature]);

  const mapServerPoolNodesToApiKeys = (rawKeys: any[], currentSession: string, baseIndex = 0): ApiKey[] => {
    return rawKeys.map((k: any, idx: number) => ({
      id: k.id || `central-${baseIndex + idx}`,
      label: k.label || `Central Node #${baseIndex + idx + 1}`,
      key: k.key || `central-${k.id || baseIndex + idx}`,
      errorCount: 0,
      usage: createEmptyUsage(currentSession),
      serverScore: typeof k.score === 'number' ? k.score : 70,
      serverAvgLatencyMs: typeof k.avgLatencyMs === 'number' ? k.avgLatencyMs : 0,
      serverSuccessCount: typeof k.successCount === 'number' ? k.successCount : 0,
      serverFailCount: typeof k.failCount === 'number' ? k.failCount : 0
    }));
  };

  const getCentralSyncRequestMeta = async (forceTokenRefresh = false) => {
    const isAdmin = userData?.role === 'admin' || userData?.role === 'superadmin' || ADMIN_EMAILS.includes(user?.email || '');
    const hasExplicitAdminGrant = userData?.centralApiAccess === true || isAdmin;
    const validLocalKeys = localKeysRef.current.map(k => k.key.trim()).filter(k => (k.startsWith('AIza') || k.startsWith('AQ.')) && k.length > 20);
    const isEligible = isAdmin || hasExplicitAdminGrant || new Set(validLocalKeys).size >= 4;

    let idToken = '';
    try {
      if (auth?.currentUser) idToken = await auth.currentUser.getIdToken(forceTokenRefresh);
    } catch {}

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (idToken) headers['Authorization'] = `Bearer ${idToken}`;

    return { isAdmin, isEligible, headers };
  };

  const drainCentralReplacements = async (): Promise<ApiKey[]> => {
    if (isReplenishingCentralRef.current || !centralPoolHasMoreRef.current) return [];
    isReplenishingCentralRef.current = true;
    const pulledAll: ApiKey[] = [];

    try {
      while (pendingCentralReplacementKeyIdsRef.current.size > 0 && centralPoolHasMoreRef.current) {
        const batchFailedIds = Array.from(pendingCentralReplacementKeyIdsRef.current).slice(0, 5);
        batchFailedIds.forEach(fid => pendingCentralReplacementKeyIdsRef.current.delete(fid));

        const currentSession = getUsageSessionId();
        const { isAdmin, isEligible, headers } = await getCentralSyncRequestMeta(false);
        const excludeSet = new Set<string>([
          ...Array.from(loadedCentralKeyIdsRef.current),
          ...centralKeysRef.current.map(k => k.id)
        ]);

        const res = await fetch('/api/central-keys-pool-sync', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            forceRefresh: false,
            limit: batchFailedIds.length,
            offset: 0,
            excludeIds: Array.from(excludeSet),
            localKeys: localKeysRef.current.map(k => k.key),
            isAdmin,
            hasExplicitAdminGrant: isEligible
          })
        });

        if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) {
          break;
        }

        const data = await res.json();
        centralPoolHasMoreRef.current = Boolean(data.hasMore);

        if (!data.success || !Array.isArray(data.keys) || data.keys.length === 0) {
          centralPoolHasMoreRef.current = false;
          break;
        }

        const newBatch = mapServerPoolNodesToApiKeys(
          data.keys.slice(0, batchFailedIds.length),
          currentSession,
          loadedCentralKeyIdsRef.current.size
        );
        newBatch.forEach(k => loadedCentralKeyIdsRef.current.add(k.id));
        pulledAll.push(...newBatch);

        const idsToReplace = new Set(batchFailedIds.slice(0, newBatch.length));

        setCentralKeys(prev => {
          const withoutDead = prev.filter(
            k =>
              k.errorCount < 2 &&
              !excludedCentralKeyIdsRef.current.has(k.id) &&
              !performanceStats.isKeyExcludedForSession(k.id) &&
              !idsToReplace.has(k.id)
          );
          const existingIds = new Set(withoutDead.map(k => k.id));
          const uniqueIncoming = newBatch.filter(nk => !existingIds.has(nk.id));
          return [...withoutDead, ...uniqueIncoming].slice(0, 20);
        });

        setItems(prev => prev.map(p =>
          p.status === 'pending'
            ? {
                ...p,
                retryAfter: undefined,
                failedKeyIds: p.failedKeyIds.filter(
                  fid => !excludedCentralKeyIdsRef.current.has(fid) && !idsToReplace.has(fid)
                )
              }
            : p
        ));

        setStatusMsg(`Replaced failed key with ${newBatch.length} new Central API key${newBatch.length === 1 ? '' : 's'}.`);
        setTick(t => t + 1);
      }
      return pulledAll;
    } catch (e) {
      console.warn('[Central Pool Replenish] Notice:', e);
      return pulledAll;
    } finally {
      isReplenishingCentralRef.current = false;
    }
  };

  const reportCentralFailureAndCheckReplenish = (keyId: string, errorMsg: string, reportToServer = false) => {
    const isExcludedNow =
      performanceStats.isKeyExcludedForSession(keyId) ||
      performanceStats.getSessionCentralFailCount(keyId) >= 2;

    if (isExcludedNow) {
      excludedCentralKeyIdsRef.current.add(keyId);
    }

    if (reportToServer) {
      fetch('/api/central-report-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keyId, success: false, errorMsg })
      }).catch(() => {});
    }

    // Immediately pull a replacement key from the central active pool whenever any key fails
    if (centralPoolHasMoreRef.current) {
      pendingCentralReplacementKeyIdsRef.current.add(keyId);
      drainCentralReplacements();
    }
  };

  const replenishCentralKeysPool = async (requestCount = 5): Promise<ApiKey[]> => {
    if (!centralPoolHasMoreRef.current) return [];
    const activeNow = centralKeysRef.current.filter(
      k => k.errorCount < 2 && !excludedCentralKeyIdsRef.current.has(k.id) && !performanceStats.isKeyExcludedForSession(k.id)
    );
    const needed = Math.min(requestCount, Math.max(1, 20 - activeNow.length));
    const currentSession = getUsageSessionId();
    const { isAdmin, isEligible, headers } = await getCentralSyncRequestMeta(false);

    if (isReplenishingCentralRef.current) return [];
    isReplenishingCentralRef.current = true;
    try {
      const excludeSet = new Set<string>([
        ...Array.from(loadedCentralKeyIdsRef.current),
        ...centralKeysRef.current.map(k => k.id)
      ]);
      const res = await fetch('/api/central-keys-pool-sync', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          forceRefresh: false,
          limit: needed,
          offset: 0,
          excludeIds: Array.from(excludeSet),
          localKeys: localKeysRef.current.map(k => k.key),
          isAdmin,
          hasExplicitAdminGrant: isEligible
        })
      });
      if (res.ok && res.headers.get('content-type')?.includes('application/json')) {
        const data = await res.json();
        centralPoolHasMoreRef.current = Boolean(data.hasMore);
        if (data.success && Array.isArray(data.keys) && data.keys.length > 0) {
          const newBatch = mapServerPoolNodesToApiKeys(
            data.keys.slice(0, needed),
            currentSession,
            loadedCentralKeyIdsRef.current.size
          );
          newBatch.forEach(k => loadedCentralKeyIdsRef.current.add(k.id));
          setCentralKeys(prev => {
            const activePrev = prev.filter(
              k => k.errorCount < 2 && !excludedCentralKeyIdsRef.current.has(k.id) && !performanceStats.isKeyExcludedForSession(k.id)
            );
            const existingIds = new Set(activePrev.map(k => k.id));
            return [...activePrev, ...newBatch.filter(nk => !existingIds.has(nk.id))].slice(0, 20);
          });
          setTick(t => t + 1);
          return newBatch;
        }
      }
      return [];
    } catch (e) {
      console.warn('[Central Pool Replenish] Notice:', e);
      return [];
    } finally {
      isReplenishingCentralRef.current = false;
    }
  };

  // Central API Keys Pool Fetch - loads top 20 BEST keys first into RAM, or rotates to new keys when rotateNew=true
  const fetchCentralKeysPool = async (forceRefresh = false, rotateNew = false): Promise<ApiKey[]> => {
    const isAdmin = userData?.role === 'admin' || userData?.role === 'superadmin' || ADMIN_EMAILS.includes(user?.email || '');

    // If not admin and central mode is locked by administrator, restrict regular users from accessing
    if (centralModeEnabled === false && !isAdmin) {
      console.log('🔒 [Central API Pool] Central mode is locked for users by administrator.');
      return [];
    }

    // If not a forced refresh and central keys are already pulled into RAM in this session, keep active pool
    if (!forceRefresh && !rotateNew && centralKeysRef.current.length > 0) {
      return centralKeysRef.current;
    }

    try {
      const currentSession = getUsageSessionId();
      const { isEligible, headers } = await getCentralSyncRequestMeta(forceRefresh);

      if (!rotateNew) {
        loadedCentralKeyIdsRef.current.clear();
        excludedCentralKeyIdsRef.current.clear();
        pendingCentralReplacementKeyIdsRef.current.clear();
        centralPoolHasMoreRef.current = true;
      }

      const excludeIdsForFetch = rotateNew ? Array.from(loadedCentralKeyIdsRef.current) : [];

      const res = await fetch('/api/central-keys-pool-sync', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          forceRefresh: true,
          limit: 20,
          offset: 0,
          excludeIds: excludeIdsForFetch,
          localKeys: localKeysRef.current.map(k => k.key),
          isAdmin,
          hasExplicitAdminGrant: isEligible
        })
      });

      if (res.ok && res.headers.get('content-type')?.includes('application/json')) {
        const data = await res.json();
        if (data.success && Array.isArray(data.keys)) {
          let pool = mapServerPoolNodesToApiKeys(
            data.keys.slice(0, 20),
            currentSession,
            rotateNew ? loadedCentralKeyIdsRef.current.size : 0
          );

          // If user clicked Refresh and we got fewer than 20 unseen keys (or 0 unseen keys because all pool keys were visited):
          if (rotateNew && pool.length < 20) {
            const totalAvailable = Number(data.totalAvailable || 0);
            const currentIds = new Set(centralKeysRef.current.map(k => k.id));

            if (pool.length === 0) {
              // Cycled through entire server pool -> reset cycle and exclude current batch first if >20 keys exist
              loadedCentralKeyIdsRef.current.clear();
              excludedCentralKeyIdsRef.current.clear();
              pendingCentralReplacementKeyIdsRef.current.clear();
              centralKeysRef.current.forEach(k => performanceStats.unexcludeKey(k.id));

              const wrapExcludeIds = totalAvailable > currentIds.size ? Array.from(currentIds) : [];
              const wrapRes = await fetch('/api/central-keys-pool-sync', {
                method: 'POST',
                headers,
                body: JSON.stringify({
                  forceRefresh: true,
                  limit: 20,
                  offset: 0,
                  excludeIds: wrapExcludeIds,
                  localKeys: localKeysRef.current.map(k => k.key),
                  isAdmin,
                  hasExplicitAdminGrant: isEligible
                })
              });
              if (wrapRes.ok && wrapRes.headers.get('content-type')?.includes('application/json')) {
                const wrapData = await wrapRes.json();
                if (wrapData.success && Array.isArray(wrapData.keys)) {
                  pool = mapServerPoolNodesToApiKeys(wrapData.keys.slice(0, 20), currentSession, 0);
                  centralPoolHasMoreRef.current = Boolean(wrapData.hasMore);
                }
              }
            } else {
              // Got 1..19 new unseen keys -> top up remaining slots up to 20 with healthiest existing keys or fresh cycle
              const newIds = new Set(pool.map(k => k.id));
              const keptHealthy = centralKeysRef.current
                .filter(k =>
                  !newIds.has(k.id) &&
                  k.errorCount < 2 &&
                  !excludedCentralKeyIdsRef.current.has(k.id) &&
                  !performanceStats.isKeyExcludedForSession(k.id)
                )
                .slice(0, 20 - pool.length);

              if (pool.length + keptHealthy.length < 20 && totalAvailable > pool.length + keptHealthy.length) {
                loadedCentralKeyIdsRef.current = new Set([
                  ...pool.map(k => k.id),
                  ...keptHealthy.map(k => k.id)
                ]);
                const fillRes = await fetch('/api/central-keys-pool-sync', {
                  method: 'POST',
                  headers,
                  body: JSON.stringify({
                    forceRefresh: true,
                    limit: 20 - pool.length - keptHealthy.length,
                    offset: 0,
                    excludeIds: Array.from(loadedCentralKeyIdsRef.current),
                    localKeys: localKeysRef.current.map(k => k.key),
                    isAdmin,
                    hasExplicitAdminGrant: isEligible
                  })
                });
                if (fillRes.ok && fillRes.headers.get('content-type')?.includes('application/json')) {
                  const fillData = await fillRes.json();
                  if (fillData.success && Array.isArray(fillData.keys)) {
                    const fillers = mapServerPoolNodesToApiKeys(
                      fillData.keys,
                      currentSession,
                      loadedCentralKeyIdsRef.current.size
                    );
                    pool = [...pool, ...keptHealthy, ...fillers].slice(0, 20);
                    centralPoolHasMoreRef.current = Boolean(fillData.hasMore);
                  }
                }
              } else {
                pool = [...pool, ...keptHealthy].slice(0, 20);
                centralPoolHasMoreRef.current = Boolean(data.hasMore);
              }
            }
          } else {
            centralPoolHasMoreRef.current = Boolean(data.hasMore);
          }

          pool.forEach(k => loadedCentralKeyIdsRef.current.add(k.id));
          excludedCentralKeyIdsRef.current.clear();
          pendingCentralReplacementKeyIdsRef.current.clear();
          setCentralKeys(pool);
          setItems(prev => prev.map(p =>
            p.status === 'pending' && p.failedKeyIds.length > 0
              ? { ...p, failedKeyIds: [], retryAfter: undefined }
              : p
          ));
          recordFirestoreRead('central_keys', 1, 'fetchCentralKeysPool:server');
          return pool;
        }
      }

      setCentralKeys([]);
      return [];
    } catch (e) {
      console.warn("Central keys pool sync notice:", e);
      return rotateNew ? centralKeysRef.current : [];
    }
  };

  const handleRefreshCentralKeys = async () => {
    try {
      const prevIds = new Set(centralKeysRef.current.map(k => k.id));
      showNotification("Refreshing Central Pool", "Fetching new Central API keys from server...", "info");
      const pool = await fetchCentralKeysPool(true, centralKeysRef.current.length > 0);
      if (pool.length > 0) {
        const newCount = pool.filter(k => !prevIds.has(k.id)).length;
        if (newCount > 0) {
          showNotification("Central Pool Refreshed", `Loaded ${newCount} new Central API key${newCount === 1 ? '' : 's'} (${pool.length} active nodes).`, "success");
        } else {
          showNotification("Central Pool Synced", `Refreshed ${pool.length} active worker nodes from central pool.`, "success");
        }
      } else {
        const uniqueKeysCount = new Set(localKeys.map(k => k.key.trim()).filter(k => (k.startsWith('AIza') || k.startsWith('AQ.')) && k.length > 20)).size;
        const isAdmin = userData?.role === 'admin' || userData?.role === 'superadmin' || ADMIN_EMAILS.includes(user?.email || '');
        if (!isAdmin && uniqueKeysCount < 4 && !userData?.centralApiAccess) {
          showNotification("Eligibility Notice", "Central API access requires at least 4 unique local API keys or Administrator approval.", "warning");
        } else {
          showNotification("Refresh Notice", "No central nodes returned from server. Check network connection.", "warning");
        }
      }
    } catch (err: any) {
      showNotification("Refresh Error", err?.message || "Failed to refresh central keys.", "error");
    }
  };

  // Auto-switch regular users to Local API mode if admin locks/turns off Central Mode
  useEffect(() => {
    const isAdmin = userData?.role === 'admin' || userData?.role === 'superadmin' || ADMIN_EMAILS.includes(user?.email || '');
    if (centralModeEnabled === false && config.apiMode === 'central' && !isAdmin) {
      setConfig(prev => ({ ...prev, apiMode: 'local' }));
      showNotification('Central API Locked', 'Central API mode has been disabled by the administrator. Switched to Local API mode.', 'warning');
    }
  }, [centralModeEnabled, config.apiMode, userData?.role, user?.email]);

  // Pull central keys into RAM once per session when user selects Central API mode (ignored if already in memory)
  useEffect(() => {
    const isAdmin = userData?.role === 'admin' || userData?.role === 'superadmin' || ADMIN_EMAILS.includes(user?.email || '');
    if (config.apiMode === 'central' && (centralModeEnabled !== false || isAdmin)) {
      if (centralKeys.length === 0) {
        fetchCentralKeysPool(false);
      }
    }
  }, [config.apiMode, centralKeys.length, centralModeEnabled, userData?.role, user?.email]);

  useEffect(() => {
    localStorage.setItem(STORAGE_HISTORY, JSON.stringify(history));
  }, [history]);

  useEffect(() => {
    localStorage.setItem(STORAGE_LOGS, JSON.stringify(logs));
  }, [logs]);

            
  // Auto-save items safely via IndexedDB and localStorage
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  useEffect(() => {
    if (!isProjectLoaded) return;
    
    // Clear project if explicitly emptied
    if (items.length === 0) {
        clearProject().catch(() => {});
        return;
    }

    const timer = setTimeout(() => {
        saveProject(items).then(() => {
            setLastAutoSave(new Date());
        }).catch(e => {
            console.warn("Auto-save failed", e);
        });
    }, 1000); // 1-second responsive debounce to ensure immediate metadata persistence
    
    return () => clearTimeout(timer);
  }, [items, isProjectLoaded]);

  // Ensure items are immediately flushed to cache on page close or reload
  useEffect(() => {
    const handleBeforeUnload = () => {
      if (itemsRef.current.length > 0) {
        saveProject(itemsRef.current);
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('pagehide', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('pagehide', handleBeforeUnload);
    };
  }, []);
  
  // Session Reset Check Timer
  useEffect(() => {
    const checkDate = setInterval(() => {
        const currentSession = getUsageSessionId();
        setKeys(prev => prev.map(k => {
            // Check if usage exists, if not or date mismatch, reset
            if (!k.usage || k.usage.date !== currentSession) {
                return { ...k, usage: createEmptyUsage(currentSession) };
            }
            return k;
        }));
    }, 60000); // Check every minute
    return () => clearInterval(checkDate);
  }, []);

  // LOAD PROJECT ON MOUNT
  useEffect(() => {
    const initProject = async () => {
      try {
        const savedItems = await loadProject();
        if (savedItems && savedItems.length > 0) {
          setItems(savedItems);
          setStatusMsg(`Restored project with ${savedItems.length} items.`);
        }
      } catch (error) {
        console.error("Failed to load project:", error);
      } finally {
        setIsProjectLoaded(true);
      }
    };
    initProject();
  }, []);

  const lastUserScrollRef = useRef(0);

  // Auto-scroll to processing item
  useEffect(() => {
    if (!isProcessing || config.autoScroll === false) return;
    if (Date.now() - lastUserScrollRef.current < 2000) return;

    const activeItem = items.find(i => i.status === 'processing');
    if (activeItem && itemRefs.current[activeItem.id]) {
      setTimeout(() => {
        if (Date.now() - lastUserScrollRef.current < 2000) return;
        itemRefs.current[activeItem.id]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 100);
    }
  }, [items.map(i => i.status).join(',')]); 

  // Scheduler Tick (500ms for fast cooldown pickup + instant resume when tab regains focus)
  useEffect(() => {
    if (!isProcessing) return;
    const interval = setInterval(() => setTick(t => t + 1), 500);
    const handleVisibilityResume = () => {
      if (document.visibilityState === 'visible') {
        setTick(t => t + 1);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityResume);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibilityResume);
    };
  }, [isProcessing]);

  // --- Drag to Scroll Handlers ---
  const handleMouseDown = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    
    if (
      target.tagName === 'INPUT' || 
      target.tagName === 'TEXTAREA' || 
      target.tagName === 'SELECT' || 
      target.closest('button') ||
      target.closest('[role="button"]') ||
      target.closest('.group.relative.border-2') || // Drop Zone
      target.closest('.cursor-ew-resize') // Custom Slider
    ) {
      return;
    }

    isDraggingRef.current = true;
    startYRef.current = e.pageY;
    if (scrollContainerRef.current) {
        startScrollTopRef.current = scrollContainerRef.current.scrollTop;
        scrollContainerRef.current.style.cursor = 'grabbing';
        scrollContainerRef.current.style.userSelect = 'none';
    }
  };

  const handleMouseUp = () => {
    isDraggingRef.current = false;
    if (scrollContainerRef.current) {
        scrollContainerRef.current.style.cursor = 'default';
        scrollContainerRef.current.style.removeProperty('user-select');
    }
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!isDraggingRef.current || !scrollContainerRef.current) return;
    e.preventDefault();
    lastUserScrollRef.current = Date.now();
    const walk = (e.pageY - startYRef.current) * 1.5; // Multiplier for faster scrolling
    scrollContainerRef.current.scrollTop = startScrollTopRef.current - walk;
  };

  // --- Actions ---

  const handleAddFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    
    const existingNames = new Set(items.map(p => p.name));
    
    const newItems: ProcessingItem[] = [];
    for (const f of Array.from(files)) {
      if ((f.type.startsWith('image/') || f.name.toLowerCase().endsWith('.eps') || f.name.toLowerCase().endsWith('.svg')) && !existingNames.has(f.name)) {
        existingNames.add(f.name);
        newItems.push({
        id: Math.random().toString(36).slice(2, 11),
        file: f,
        name: f.name,
        size: f.size,
        thumb: null,
        blob: null,
        status: 'pending',
        attempts: 0,
        title: '',
        keywords: '',
        failedKeyIds: []
      });
      }
    }

    if (newItems.length > 0) {
      setItems(prev => [...prev, ...newItems]);

      const compressQueue = [...newItems];
      const processCompression = async () => {
        const workerCount = Math.min(4, Math.max(2, compressQueue.length));
        const workers = Array(workerCount).fill(null).map(async () => {
          while (compressQueue.length > 0) {
            const item = compressQueue.shift();
            if (!item) break;

            setItems(prev => prev.map(p => p.id === item.id ? { ...p, status: 'compressing' } : p));
            try {
              const { blob, dataUrl } = await compressImage(item.file!, 50);
              setItems(prev => prev.map(p => p.id === item.id ? { ...p, blob, thumb: dataUrl, status: 'pending' } : p));
            } catch (err) {
              console.error(err);
              setItems(prev => prev.map(p => p.id === item.id ? { ...p, status: 'error', errorMsg: 'Preparation failed' } : p));
            }
          }
        });
        await Promise.all(workers);
        setStatusMsg('Preparation complete.');
      };
      
      processCompression();
    }
    
    const fileInput = document.getElementById('fileInput') as HTMLInputElement;
    if (fileInput) fileInput.value = '';
  };

  const updateItem = useCallback((id: string, field: 'title' | 'keywords' | 'category', value: string) => {
    setItems(prev => prev.map(p => p.id === id ? { ...p, [field]: value } : p));
  }, []);

  const removeItem = useCallback((id: string) => {
    setItems(prev => prev.filter(p => p.id !== id));
  }, []);

  const handleRegenerate = useCallback((id: string) => {
    // Completely reset the item for a fresh start
    setItems(prev => prev.map(p => p.id === id ? {
      ...p,
      status: 'pending',
      title: config.onlyCategory ? p.title : '',
      keywords: config.onlyCategory ? p.keywords : '',
      category: '',
      errorMsg: undefined,
      attempts: 0,
      assignedKeyId: undefined,
      failedKeyIds: [], // Important: Reset failure history
      retryAfter: undefined
    } : p));
    setIsProcessing(true); // Auto-start
  }, [config.onlyCategory]);

  const handleRetryFailed = () => {
      // Find all error/failed items and reset them
      setItems(prev => prev.map(p => {
          if (p.status === 'error' || (p.status === 'pending' && p.attempts > 0)) {
              return {
                  ...p,
                  status: 'pending',
                  errorMsg: undefined,
                  assignedKeyId: undefined,
                  // We deliberately do NOT reset failedKeyIds completely here to encourage trying *new* keys,
                  // UNLESS the item had failed on "All keys", in which case we must reset to try again.
                  failedKeyIds: p.errorMsg?.includes('All API keys') ? [] : p.failedKeyIds,
                  attempts: 0,
                  retryAfter: undefined
              };
          }
          return p;
      }));
      setIsProcessing(true);
      setStatusMsg("Retrying failed items...");
  };

  const handleResetUsage = (id: string) => {
      if (window.confirm('Are you sure you want to manually reset usage counts, errors, and re-include this key?')) {
          const currentSession = getUsageSessionId();
          setKeys(prev => prev.map(k => {
              if (k.id === id) {
                  return { 
                      ...k, 
                      errorCount: 0, // Reset errors too
                      cooldownUntil: undefined,
                      usage: createEmptyUsage(currentSession) 
                  };
              }
              return k;
          }));
          performanceStats.unexcludeKey(id);
          setItems(prev => prev.map(p => (p.failedKeyIds && p.failedKeyIds.includes(id))
              ? { ...p, failedKeyIds: p.failedKeyIds.filter(fk => fk !== id), retryAfter: undefined }
              : p
          ));
      }
  };

  const handleResetAllUsage = () => {
      if (window.confirm('Are you sure you want to manually reset usage counts, errors, cooldowns, and re-include all excluded keys?')) {
          const currentSession = getUsageSessionId();
          excludedCentralKeyIdsRef.current.clear();
          pendingCentralReplacementKeyIdsRef.current.clear();
          setKeys(prev => prev.map(k => ({
              ...k,
              errorCount: 0,
              cooldownUntil: undefined,
              usage: createEmptyUsage(currentSession)
          })));
          performanceStats.resetSessionPool();
          setItems(prev => prev.map(p => p.failedKeyIds && p.failedKeyIds.length > 0
              ? { ...p, failedKeyIds: [], retryAfter: undefined }
              : p
          ));
          if (config.apiMode === 'central') {
            fetchCentralKeysPool(true);
          }
          setStatusMsg('All keys reset and re-included in active pool.');
      }
  };

  const handleCopy = useCallback((item: ProcessingItem) => {
    const safeName = `"${item.name.replace(/"/g, '""')}"`;
    const safeTitle = `"${item.title.replace(/"/g, '""')}"`;
    const safeKeys = `"${item.keywords.replace(/"/g, '""')}"`;
    const safeCategory = `"${getCategoryId(item.category).replace(/"/g, '""')}"`;
    const row = `${safeName},${safeTitle},${safeKeys},${safeCategory}`;
    navigator.clipboard.writeText(row);
  }, []);

  // --- Processing Engine (Batch Enabled) ---

  const getModelDelay = (modelId: string) => {
    if (modelId === 'turbo') return 4500;
    const model = MODELS.find(m => m.id === modelId);
    if (!model) return 12500;
    return (60000 / model.rpm) + 500;
  };

  
  const startCategoryBatchProcessing = async (
    batchItems: ProcessingItem[], 
    keyObj: ApiKey,
    explicitAssignmentId?: string,
    explicitAbortController?: AbortController
  ) => {
    const isCentral = config.apiMode === 'central' || keyObj.key.startsWith('central-');
    const assignmentId = explicitAssignmentId || `${isCentral ? 'central_cat' : 'local_cat'}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const abortController = explicitAbortController || new AbortController();

    // 0. ATOMIC OWNERSHIP CLAIM CHECK (Key check first, then task locks)
    if (keyClaimLockRef.current.has(keyObj.id)) return;

    const validBatch: ProcessingItem[] = [];
    for (const item of batchItems) {
        if (!taskClaimLockRef.current.has(item.id)) {
            taskClaimLockRef.current.set(item.id, assignmentId);
            validBatch.push(item);
        }
    }
    if (validBatch.length === 0) return;
    keyClaimLockRef.current.set(keyObj.id, assignmentId);

    activeCentralAssignmentsRef.current.set(assignmentId, {
      assignmentId,
      stage: 'category',
      itemIds: validBatch.map(b => b.id),
      keyId: keyObj.id,
      keyLabel: keyObj.label,
      apiType: isCentral ? 'central' : 'local',
      startTime: Date.now(),
      abortController,
      reassigned: false,
      completed: false
    });
    for (const item of validBatch) {
      const prevMeta = itemAssignmentMapRef.current.get(item.id);
      itemAssignmentMapRef.current.set(item.id, {
        assignmentId,
        reassignmentsCount: prevMeta ? prevMeta.reassignmentsCount : 0
      });
    }

    // 1. Mark all as processing
    setItems(prev => prev.map(p => validBatch.find(b => b.id === p.id) ? { 
      ...p, 
      status: 'processing', 
      assignedKeyId: keyObj.id 
    } : p));

    setStatusMsg(`Fetching categories for ${batchItems.length} items (${keyObj.label})...`);
    const batchStartTime = Date.now();

    try {
      const payload = batchItems.map(item => {
        const cleanName = item.name ? item.name.replace(/\.[^/.]+$/, '').replace(/[-_]+/g, ' ').trim() : '';
        const effectiveTitle = item.title?.trim() || cleanName || 'Stock Photo';
        return {
          id: item.id,
          title: effectiveTitle,
          base64Image: item.thumb || undefined
        };
      });
      let results: any;
      let usedModel = config.model;

      if (config.model === 'turbo') {
        usedModel = getBestTurboModel(turboCategoryStatsRef);
        const startTime = Date.now();
        try {
            sessionRequestCountRef.current += 1;
            results = await generateCategoriesBatch(
              keyObj.key,
              payload,
              usedModel,
              (msg) => {
                setItems(prev => prev.map(p => batchItems.find(b => b.id === p.id) ? { ...p, progressMsg: msg } : p));
              },
              localKeys.map(k => k.key),
              userData?.role === 'admin',
              userData?.centralApiAccess === true,
              abortController.signal
            );
            const elapsed = Date.now() - startTime;
            if (!turboCategoryStatsRef.current[usedModel]) {
                turboCategoryStatsRef.current[usedModel] = { latencies: [], fails: 0, lastFailTime: 0 };
            }
            turboCategoryStatsRef.current[usedModel].latencies.push(elapsed);
        } catch (err) {
            if (!turboCategoryStatsRef.current[usedModel]) {
                turboCategoryStatsRef.current[usedModel] = { latencies: [], fails: 0, lastFailTime: 0 };
            }
            turboCategoryStatsRef.current[usedModel].fails += 1;
            turboCategoryStatsRef.current[usedModel].lastFailTime = Date.now();
            throw err;
        }
      } else {
        sessionRequestCountRef.current += 1;
        results = await generateCategoriesBatch(
            keyObj.key, 
            payload, 
            config.model,
            (msg) => {
              setItems(prev => prev.map(p => batchItems.find(b => b.id === p.id) ? { ...p, progressMsg: msg } : p));
            },
            localKeys.map(k => k.key),
            userData?.role === 'admin',
            userData?.centralApiAccess === true,
            abortController.signal
        );
      }

      // Check if reassigned / completed
      if (assignmentId) {
        const activeRecord = activeCentralAssignmentsRef.current.get(assignmentId);
        if (activeRecord?.reassigned) {
          return;
        }
        if (activeRecord) activeRecord.completed = true;
        centralCompletedDurationsRef.current.push(Date.now() - batchStartTime);
        if (centralCompletedDurationsRef.current.length > 20) {
          centralCompletedDurationsRef.current.shift();
        }
      }

      setItems(prev => prev.map(p => {
          if (results && results[p.id] && results[p.id].category?.trim()) {
              if (assignmentId) {
                const currentItemAssignment = itemAssignmentMapRef.current.get(p.id);
                if (currentItemAssignment && currentItemAssignment.assignmentId !== assignmentId) {
                  return p;
                }
              }
              return { 
                 ...p, 
                 status: 'done', 
                 category: results[p.id].category,
                 assignedKeyId: undefined,
                 retryAfter: undefined,
                 failedKeyIds: [],
                 file: null,
                 blob: null
              };
          }
          // If this item was part of this batch but not returned by AI, reset to pending so it NEVER gets stuck
          if (validBatch.some(b => b.id === p.id)) {
              return {
                 ...p,
                 status: 'pending',
                 assignedKeyId: undefined,
                 attempts: p.attempts + 1,
                 retryAfter: Date.now() + 1500
              };
          }
          return p;
      }));
      
      const cooldownMs = getModelDelay(usedModel || config.model);
      
      setKeys(prev => prev.map(k => {
        if (k.id === keyObj.id) {
            const currentSession = getUsageSessionId();
            const newUsage = (k.usage && k.usage.date === currentSession)
              ? { ...createEmptyUsage(currentSession), ...k.usage }
              : createEmptyUsage(currentSession);

            if (usedModel === 'gemini-4-hydrogen') newUsage.flash_4_hydrogen = (newUsage.flash_4_hydrogen || 0) + 1;
            else if (usedModel === 'gemini-3.8-flash') newUsage.flash_3_8 = (newUsage.flash_3_8 || 0) + 1;
            else if (usedModel === 'gemini-3.6-flash') newUsage.flash_3_6 = (newUsage.flash_3_6 || 0) + 1;
            else if (usedModel === 'gemini-3.5-flash-lite') newUsage.flash_3_5_lite = (newUsage.flash_3_5_lite || 0) + 1;
            else if (usedModel.includes('gemini-3.1-flash-lite')) newUsage.flash_3_1_lite = (newUsage.flash_3_1_lite || 0) + 1;
            else if (usedModel.includes('gemini-3-flash')) newUsage.flash_3 = (newUsage.flash_3 || 0) + 1;
            else if (usedModel.includes('gemini-2.5-flash-lite')) newUsage.lite = (newUsage.lite || 0) + 1;
            else if (usedModel.includes('gemini-2.5-flash')) newUsage.flash = (newUsage.flash || 0) + 1;

            return { 
                 ...k, 
                 errorCount: Math.max(0, k.errorCount - 1),
                 cooldownUntil: Date.now() + cooldownMs,
                 usage: newUsage
            };
        }
        return k;
      }));
      
      const batchDuration = Date.now() - batchStartTime;
      performanceStats.recordExecution({
        modelId: usedModel,
        modelName: MODELS.find(m => m.id === usedModel)?.name,
        keyId: keyObj.id,
        keyLabel: keyObj.label,
        apiType: isCentral ? 'central' : 'local',
        durationMs: batchDuration,
        itemCount: batchItems.length,
        success: true
      });

      setStatusMsg("Pipeline active...");

    } catch (error: any) {
      const isReassigned = assignmentId && activeCentralAssignmentsRef.current.get(assignmentId)?.reassigned;
      if (isReassigned) {
        return;
      }
      const isExternalAbort = abortController.signal.aborted;
      if (isExternalAbort) {
        // Revert batch items back to pending so they never remain stuck in 'processing'
        setItems(prev => prev.map(p => {
          if (validBatch.some(b => b.id === p.id) && (p.status === 'processing' || p.status === 'compressing')) {
            return { ...p, status: 'pending', assignedKeyId: undefined, progressMsg: undefined };
          }
          return p;
        }));
        return;
      }

      console.error("Batch processing error:", error);
      
      const errorMessage = error.message || "Unknown error";
      const isQuota = errorMessage.includes('QUOTA_EXCEEDED') || errorMessage.includes('429');
      const isInvalid = errorMessage.includes('INVALID_KEY');
      const isTimeout = errorMessage.includes('TIMEOUT');
      
      const cooldownMs = isQuota ? 30000 : (isInvalid ? 60000 : (isTimeout ? 15000 : 10000)); 

      const batchDuration = Date.now() - batchStartTime;
      performanceStats.recordExecution({
        modelId: config.model,
        modelName: MODELS.find(m => m.id === config.model)?.name,
        keyId: keyObj.id,
        keyLabel: keyObj.label,
        apiType: isCentral ? 'central' : 'local',
        durationMs: batchDuration,
        itemCount: batchItems.length,
        success: false,
        errorMsg: errorMessage
      });

      if (isCentral) {
        reportCentralFailureAndCheckReplenish(keyObj.id, errorMessage, isTimeout);
      }

      setKeys(prev => prev.map(k => {
          if (k.id === keyObj.id) {
              return { 
                  ...k, 
                  errorCount: k.errorCount + 1,
                  cooldownUntil: Date.now() + cooldownMs
              };
          }
          return k;
      }));

      setItems(prev => {
        const activeKeys = keys.filter(k =>
          isCentral ? (k.errorCount < 2 && !performanceStats.isKeyExcludedForSession(k.id) && k.id !== keyObj.id) : k.errorCount < 20
        );
        return prev.map(p => {
            if (batchItems.find(b => b.id === p.id)) {
                const newFailedKeys = [...(p.failedKeyIds || []), keyObj.id];
                const allKeysExhausted = activeKeys.length === 0 || activeKeys.every(k => newFailedKeys.includes(k.id));
                const backoffDelay = isCentral ? Math.min(1000 * Math.pow(1.5, p.attempts), 10000) : Math.min(2000 * Math.pow(2, p.attempts), 120000);
                
                if (allKeysExhausted) {
                     return {
                          ...p,
                          status: 'pending',
                          errorMsg: errorMessage,
                          progressMsg: undefined,
                          assignedKeyId: undefined,
                          failedKeyIds: [],
                          attempts: p.attempts + 1,
                          retryAfter: Date.now() + (isCentral ? 1500 : Math.max(backoffDelay, 30000))
                     };
                } else {
                     return {
                          ...p,
                          status: 'pending',
                          errorMsg: errorMessage,
                          progressMsg: undefined,
                          assignedKeyId: undefined,
                          failedKeyIds: newFailedKeys,
                          attempts: p.attempts + 1,
                          retryAfter: Date.now() + backoffDelay
                     };
                }
            }
            return p;
        });
      });
      
      setStatusMsg(`Error: ${errorMessage.substring(0, 40)}`);
    } finally {
        if (assignmentId) {
          activeCentralAssignmentsRef.current.delete(assignmentId);
        }
        if (keyClaimLockRef.current.get(keyObj.id) === assignmentId) {
          keyClaimLockRef.current.delete(keyObj.id);
        }
        for (const item of validBatch) {
          if (taskClaimLockRef.current.get(item.id) === assignmentId) {
            taskClaimLockRef.current.delete(item.id);
          }
        }
    }
  };
  const startBatchProcessing = async (
    batchItems: ProcessingItem[], 
    keyObj: ApiKey,
    explicitAssignmentId?: string,
    explicitAbortController?: AbortController
  ) => {
    const isCentral = config.apiMode === 'central' || keyObj.key.startsWith('central-');
    const assignmentId = explicitAssignmentId || `${isCentral ? 'central_title' : 'local_title'}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const abortController = explicitAbortController || new AbortController();

    // 0. ATOMIC OWNERSHIP CLAIM CHECK (Check key first, then task locks)
    if (keyClaimLockRef.current.has(keyObj.id)) return;

    const validBatch: ProcessingItem[] = [];
    for (const item of batchItems) {
        if (!taskClaimLockRef.current.has(item.id)) {
            taskClaimLockRef.current.set(item.id, assignmentId);
            validBatch.push(item);
        }
    }
    if (validBatch.length === 0) return;
    keyClaimLockRef.current.set(keyObj.id, assignmentId);

    activeCentralAssignmentsRef.current.set(assignmentId, {
      assignmentId,
      stage: 'title',
      itemIds: validBatch.map(b => b.id),
      keyId: keyObj.id,
      keyLabel: keyObj.label,
      apiType: isCentral ? 'central' : 'local',
      startTime: Date.now(),
      abortController,
      reassigned: false,
      completed: false
    });
    for (const item of validBatch) {
      const prevMeta = itemAssignmentMapRef.current.get(item.id);
      itemAssignmentMapRef.current.set(item.id, {
        assignmentId,
        reassignmentsCount: prevMeta ? prevMeta.reassignmentsCount : 0
      });
    }

    // 1. Mark all as processing
    setItems(prev => prev.map(p => validBatch.find(b => b.id === p.id) ? { 
      ...p, 
      status: 'processing', 
      assignedKeyId: keyObj.id 
    } : p));

    setStatusMsg(`Processing batch of ${batchItems.length} items (${keyObj.label})...`);

    const batchStartTime = Date.now();

    try {
      const payload = batchItems.map(item => {
          if (!item.thumb) throw new Error("Missing thumbnail");
          return { id: item.id, base64Image: item.thumb };
      });

      let results: any;
      let usedModel = config.model;

      if (config.model === 'turbo') {
        usedModel = getBestTurboModel(turboTitleStatsRef);
        const startTime = Date.now();
        try {
            sessionRequestCountRef.current += 2;
            results = await generateMetadataBatch(
              keyObj.key,
              payload,
              { ...config, model: usedModel },
              (msg) => {
                setItems(prev => prev.map(p => batchItems.find(b => b.id === p.id) ? { ...p, progressMsg: msg } : p));
              },
              localKeys.map(k => k.key),
              userData?.role === 'admin',
              userData?.centralApiAccess === true,
              abortController.signal
            );
            const elapsed = Date.now() - startTime;
            if (!turboTitleStatsRef.current[usedModel]) {
                turboTitleStatsRef.current[usedModel] = { latencies: [], fails: 0, lastFailTime: 0 };
            }
            turboTitleStatsRef.current[usedModel].latencies.push(elapsed);
        } catch (err) {
            if (!turboTitleStatsRef.current[usedModel]) {
                turboTitleStatsRef.current[usedModel] = { latencies: [], fails: 0, lastFailTime: 0 };
            }
            turboTitleStatsRef.current[usedModel].fails += 1;
            turboTitleStatsRef.current[usedModel].lastFailTime = Date.now();
            throw err;
        }
      } else {
        sessionRequestCountRef.current += 2;
        results = await generateMetadataBatch(
            keyObj.key, 
            payload, 
            config,
            (msg) => {
              setItems(prev => prev.map(p => batchItems.find(b => b.id === p.id) ? { ...p, progressMsg: msg } : p));
            },
            localKeys.map(k => k.key),
            userData?.role === 'admin',
            userData?.centralApiAccess === true,
            abortController.signal
        );
      }

      // Check if reassigned / completed
      if (assignmentId) {
        const activeRecord = activeCentralAssignmentsRef.current.get(assignmentId);
        if (activeRecord?.reassigned) {
          return;
        }
        if (activeRecord) activeRecord.completed = true;
        centralCompletedDurationsRef.current.push(Date.now() - batchStartTime);
        if (centralCompletedDurationsRef.current.length > 20) {
          centralCompletedDurationsRef.current.shift();
        }
      }

      setItems(prev => prev.map(p => {
          if (results && results[p.id] && results[p.id].title?.trim()) {
              if (assignmentId) {
                const currentItemAssignment = itemAssignmentMapRef.current.get(p.id);
                if (currentItemAssignment && currentItemAssignment.assignmentId !== assignmentId) {
                  return p;
                }
              }
              return { 
                 ...p, 
                 status: 'pending', // Pending for category phase
                 title: results[p.id].title, 
                 keywords: results[p.id].keywords,
                 category: '',
                 assignedKeyId: undefined,
                 metadataKeyId: keyObj.id,
                 retryAfter: undefined,
                 failedKeyIds: [],
                 usedModel: usedModel,
                 attempts: 0
              };
          }
          // If this item was part of this batch but not returned by AI, reset to pending so it NEVER gets stuck
          if (validBatch.some(b => b.id === p.id)) {
              return {
                 ...p,
                 status: 'pending',
                 assignedKeyId: undefined,
                 attempts: p.attempts + 1,
                 retryAfter: Date.now() + 1500
              };
          }
          return p;
      }));
      
      const cooldownMs = getModelDelay(usedModel || config.model);
      
      setKeys(prev => prev.map(k => {
        if (k.id === keyObj.id) {
            const currentSession = getUsageSessionId();
            const newUsage = (k.usage && k.usage.date === currentSession)
              ? { ...createEmptyUsage(currentSession), ...k.usage }
              : createEmptyUsage(currentSession);

            if (usedModel === 'gemini-4-hydrogen') newUsage.flash_4_hydrogen = (newUsage.flash_4_hydrogen || 0) + 1;
            else if (usedModel === 'gemini-3.8-flash') newUsage.flash_3_8 = (newUsage.flash_3_8 || 0) + 1;
            else if (usedModel === 'gemini-3.6-flash') newUsage.flash_3_6 = (newUsage.flash_3_6 || 0) + 1;
            else if (usedModel === 'gemini-3.5-flash-lite') newUsage.flash_3_5_lite = (newUsage.flash_3_5_lite || 0) + 1;
            else if (usedModel.includes('gemini-3.1-flash-lite')) newUsage.flash_3_1_lite = (newUsage.flash_3_1_lite || 0) + 1;
            else if (usedModel.includes('gemini-3-flash')) newUsage.flash_3 = (newUsage.flash_3 || 0) + 1;
            else if (usedModel.includes('gemini-2.5-flash-lite')) newUsage.lite = (newUsage.lite || 0) + 1;
            else if (usedModel.includes('gemini-2.5-flash')) newUsage.flash = (newUsage.flash || 0) + 1;

            return { 
                ...k, 
                errorCount: Math.max(0, k.errorCount - 1),
                cooldownUntil: Date.now() + cooldownMs,
                usage: newUsage
            };
        }
        return k;
      }));
      
      const batchDuration = Date.now() - batchStartTime;
      const totalTime = parseInt(localStorage.getItem('TOTAL_PROCESSING_TIME') || '0', 10) + batchDuration;
      const totalBatches = parseInt(localStorage.getItem('TOTAL_BATCHES_PROCESSED') || '0', 10) + 1;
      localStorage.setItem('TOTAL_PROCESSING_TIME', totalTime.toString());
      localStorage.setItem('TOTAL_BATCHES_PROCESSED', totalBatches.toString());
      
      const newAvg = totalTime / totalBatches;
      localStorage.setItem('AVG_PROCESSING_TIME', Math.round(newAvg).toString());

      const newLog: ProcessingLog = {
        id: Math.random().toString(36).slice(2),
        timestamp: new Date().toISOString(),
        itemCount: batchItems.length,
        durationMs: batchDuration
      };
      setLogs(prev => [newLog, ...prev].slice(0, 250));

      performanceStats.recordExecution({
        modelId: usedModel,
        modelName: MODELS.find(m => m.id === usedModel)?.name,
        keyId: keyObj.id,
        keyLabel: keyObj.label,
        apiType: isCentral ? 'central' : 'local',
        durationMs: batchDuration,
        itemCount: batchItems.length,
        success: true
      });

    } catch (error: any) {
      const isReassigned = assignmentId && activeCentralAssignmentsRef.current.get(assignmentId)?.reassigned;
      if (isReassigned) {
        return;
      }
      const isExternalAbort = abortController.signal.aborted;
      if (isExternalAbort) {
        // Revert batch items back to pending so they never remain stuck in 'processing'
        setItems(prev => prev.map(p => {
          if (validBatch.some(b => b.id === p.id) && (p.status === 'processing' || p.status === 'compressing')) {
            return { ...p, status: 'pending', assignedKeyId: undefined, progressMsg: undefined };
          }
          return p;
        }));
        return;
      }

      console.warn(`Key ${keyObj.label} failed for batch:`, error);
      
      const errMsg = error.message || "";
      let cooldownTime = 0;
      let errorPenalty = 1;
      const errorMsgText = (typeof error !== 'undefined' ? error.message : "") || "";

      const batchDuration = Date.now() - batchStartTime;
      performanceStats.recordExecution({
        modelId: config.model,
        modelName: MODELS.find(m => m.id === config.model)?.name,
        keyId: keyObj.id,
        keyLabel: keyObj.label,
        apiType: isCentral ? 'central' : 'local',
        durationMs: batchDuration,
        itemCount: batchItems.length,
        success: false,
        errorMsg: errMsg
      });

      if (isCentral) {
        reportCentralFailureAndCheckReplenish(keyObj.id, errMsg, errorMsgText.includes('TIMEOUT'));
      }

      if (errorMsgText.includes('INVALID_KEY')) {
        errorPenalty = 1; // Count standard error
        cooldownTime = 60 * 1000;
      } else if (errorMsgText.includes('QUOTA_EXCEEDED') || errorMsgText.includes('429')) {
        if (errorMsgText.toLowerCase().includes('billing') || errorMsgText.toLowerCase().includes('plan')) {
            cooldownTime = 30 * 60 * 1000; // 30 mins
            errorPenalty = 1;
        } else {
            cooldownTime = 30 * 1000; // 30 seconds
            errorPenalty = 1;
        }
      } else if (errorMsgText.includes('TIMEOUT')) {
        cooldownTime = 15 * 1000;
        errorPenalty = 1;
      } else {
        cooldownTime = 5 * 1000;
        errorPenalty = 1;
      }

      setKeys(prevKeys => prevKeys.map(k => {
          if (k.id === keyObj.id) {
              return { 
                ...k, 
                errorCount: k.errorCount + errorPenalty,
                cooldownUntil: cooldownTime > 0 ? Date.now() + cooldownTime : undefined
              };
          }
          return k;
      }));

      // Revert items to pending cleanly
      setItems(prev => {
        const activeKeys = keys.filter(k =>
          isCentral ? (k.errorCount < 2 && !performanceStats.isKeyExcludedForSession(k.id) && k.id !== keyObj.id) : k.errorCount < 20
        );
        
        return prev.map(p => {
            if (batchItems.find(b => b.id === p.id)) {
                const newFailedKeys = [...(p.failedKeyIds || []), keyObj.id];
                const allKeysExhausted = activeKeys.length === 0 || activeKeys.every(k => newFailedKeys.includes(k.id));
                const backoffDelay = isCentral ? Math.min(1000 * Math.pow(1.5, p.attempts), 10000) : Math.min(2000 * Math.pow(2, p.attempts), 120000);
                if (allKeysExhausted) {
                     return {
                          ...p,
                          status: 'pending',
                          assignedKeyId: undefined,
                          failedKeyIds: [],
                          attempts: p.attempts + 1,
                          retryAfter: Date.now() + (isCentral ? 1500 : Math.max(backoffDelay, 30000))
                     };
                } else {
                     return {
                          ...p,
                          status: 'pending',
                          assignedKeyId: undefined,
                          failedKeyIds: newFailedKeys,
                          attempts: p.attempts + 1,
                          retryAfter: Date.now() + backoffDelay 
                     };
                }
            }
            return p;
        });
      });
      setStatusMsg(cooldownTime > 0 ? `Rate limit hit. Cooling down...` : `Batch failed. Rotating keys...`);
    } finally {
        if (assignmentId) {
          activeCentralAssignmentsRef.current.delete(assignmentId);
        }
        if (keyClaimLockRef.current.get(keyObj.id) === assignmentId) {
          keyClaimLockRef.current.delete(keyObj.id);
        }
        for (const item of validBatch) {
          if (taskClaimLockRef.current.get(item.id) === assignmentId) {
            taskClaimLockRef.current.delete(item.id);
          }
        }
    }
  };

  const handleExport = () => {
    const completedItems = items.filter(i => i.status === 'done');
    if (completedItems.length === 0) return;

    const headers = ['Filename', 'Title', 'Keywords', 'Category'];
    const rows = completedItems.map(i => {
      let fileName = i.name;
      if (config.targetExtension) {
        const lastDotIndex = fileName.lastIndexOf('.');
        if (lastDotIndex !== -1) {
            fileName = fileName.substring(0, lastDotIndex) + config.targetExtension;
        } else {
            fileName = fileName + config.targetExtension;
        }
      }

      const safeName = `"${fileName.replace(/"/g, '""')}"`;
      const safeTitle = `"${i.title.replace(/"/g, '""')}"`;
      const safeKeys = `"${i.keywords.replace(/"/g, '""')}"`;
      const safeCategory = `"${getCategoryId(i.category).replace(/"/g, '""')}"`;
      return `${safeName},${safeTitle},${safeKeys},${safeCategory}`;
    });
    const csvContent = [headers.join(','), ...rows].join('\n');
    
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    
    const dateObj = new Date();
    const dateStr = dateObj.toISOString().split('T')[0];
    const timeStrFormat = dateObj.toTimeString().split(' ')[0].replace(/:/g, '-');
    let exportFileName = `${items.length}.csv`;
    if (config.exportFilenameTemplate) {
        exportFileName = config.exportFilenameTemplate
            .replace('{count}', items.length.toString())
            .replace('{date}', dateStr)
            .replace('{time}', timeStrFormat);
        if (!exportFileName.toLowerCase().endsWith('.csv')) exportFileName += '.csv';
    }
    
    link.setAttribute('download', exportFileName);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    // Local-First: Persist only minimal credits & totalProcessedImages on CSV export
    if (userData) {
      const newlyExportedItems = completedItems.filter(i => !(i as any).exported);
      const numExported = newlyExportedItems.length;
      
      if (numExported > 0) {
          const creditsPerImage = config.onlyCategory ? 1 : 2;
          const updates: any = {
              totalProcessedImages: increment(numExported)
          };
          if (!userData.unlimited) {
              updates.credits = increment(-(numExported * creditsPerImage));
          }
          
          // Single atomic updateDoc on users document only (guarded against quota errors)
          if (!isFirestoreQuotaExhausted()) {
            const userRef = doc(db, 'users', userData.uid);
            updateDoc(userRef, updates)
              .then(() => recordFirestoreWrite('users', 1, 'App:exportCreditsUpdate'))
              .catch(e => handleFirestoreError(e, 'App:exportCreditsUpdate'));
          }
          
          // Local Activity Summary saved exclusively in localStorage
          const dateObj = new Date();
          const pad = (n: number) => n < 10 ? '0' + n : n;
          const dateStr = dateObj.getFullYear() + '-' + pad(dateObj.getMonth() + 1) + '-' + pad(dateObj.getDate());
          
          let summary = JSON.parse(localStorage.getItem('userActivitySummary') || '{"totalProcessed":0,"daily":{}}');
          summary.totalProcessed += numExported;
          summary.daily[dateStr] = (summary.daily[dateStr] || 0) + numExported;
          localStorage.setItem('userActivitySummary', JSON.stringify(summary));
          
          setUserData(prev => prev ? {
              ...prev,
              totalProcessedImages: prev.totalProcessedImages + numExported,
              credits: prev.unlimited ? prev.credits : (prev.credits - (numExported * creditsPerImage))
          } : null);
          
          if (config.apiMode === 'central') {
              const consumed = numExported * creditsPerImage;
              try {
                  const saved = localStorage.getItem('centralUsageStats');
                  let currentLocalUsed = 0;
                  if (saved) {
                      const stats = JSON.parse(saved);
                      currentLocalUsed = stats.usedRequests || 0;
                      stats.usedRequests += consumed;
                      stats.remainingRequests = Math.max(0, stats.totalRequests - stats.usedRequests);
                      stats.remainingImages = Math.floor(stats.remainingRequests / 2);
                      stats.isLimitReached = stats.usedRequests >= stats.totalRequests;
                      localStorage.setItem('centralUsageStats', JSON.stringify(stats));
                      window.dispatchEvent(new Event('central-usage-update-local'));
                  }

                  // Consolidate into debounced batch deduction to avoid hammering Vercel functions per image
                  deductCentralUsageDebounced(consumed, currentLocalUsed, {
                      uid: userData.uid,
                      email: userData.email,
                      role: userData.role
                  });
              } catch (e) {
                  console.error("Local stats update error:", e);
              }
          }

          // Mark items as exported locally to prevent duplicate writes
          setItems(prev => prev.map(i => i.status === 'done' ? { ...i, exported: true } : i));
      }
    }

    const newRecord: HistoryRecord = {
      id: Math.random().toString(36).slice(2),
      timestamp: new Date().toISOString(),
      itemCount: completedItems.length,
      csv: csvContent
    };
    setHistory(prev => [newRecord, ...prev].slice(0, 20));
    
    const allDone = items.length > 0 && items.every(i => i.status === 'done');
    if (allDone) {
        setItems([]);
        
        setStatusMsg("Export complete! CSV file has been downloaded. All items cleared.");
    } else {
        setStatusMsg(`Exported partial CSV with ${completedItems.length} items.`);
    }
    const totalRequests = completedItems.length * 2;
    sessionRequestCountRef.current = 0; // Reset for next session
    localStorage.setItem('sessionReqCount', '0');
    
    let timeStr = '0s';
    
    {
      const elapsedSecs = Math.floor(elapsedMs / 1000);
      const m = Math.floor(elapsedSecs / 60);
      const s = elapsedSecs % 60;
      timeStr = m > 0 ? `${m}m ${s}s` : `${s}s`;
    }
    
    setExportStats({ count: completedItems.length, path: exportFileName, elapsedTime: timeStr, requestCount: totalRequests, timeSaved: '' });
    setShowExportModal(true);
  };

  const playSuccessSound = () => {
    try {
        const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
        const oscillator = audioContext.createOscillator();
        const gainNode = audioContext.createGain();
        
        oscillator.connect(gainNode);
        gainNode.connect(audioContext.destination);
        
        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(523.25, audioContext.currentTime); // C5
        oscillator.frequency.exponentialRampToValueAtTime(1046.5, audioContext.currentTime + 0.1); // C6
        
        gainNode.gain.setValueAtTime(0.1, audioContext.currentTime);
        gainNode.gain.exponentialRampToValueAtTime(0.001, audioContext.currentTime + 0.5);
        
        oscillator.start();
        oscillator.stop(audioContext.currentTime + 0.5);
    } catch (e) {
        console.error("Audio play failed", e);
    }
  };

  useEffect(() => {
    if (!isProcessing) return;

    if (schedulerRunningRef.current) {
        scheduleAgainRef.current = true;
        return;
    }
    schedulerRunningRef.current = true;
    scheduleAgainRef.current = false;
    
    try {
    const isPlanExpired = isUserPlanExpired(userData);

    if (userData && isPlanExpired) {
        setIsProcessing(false);
        setStatusMsg('প্রসেসিং স্থগিত: আপনার ১ মাসের সাবস্ক্রিপশনের মেয়াদ শেষ হয়েছে।');
        showNotification('প্ল্যানের মেয়াদ শেষ!', 'আপনার ১ মাসের সাবস্ক্রিপশনের মেয়াদ শেষ হয়েছে এবং ক্রেডিট শূন্য (০) হয়েছে। আনলিমিটেড ব্যবহার করতে প্ল্যান রিনিউ করুন (৳২০০/মাস)।', 'warning');
        return;
    }

    if (userData && !userData.unlimited && (userData.credits ?? 0) <= 0) {
        setIsProcessing(false);
        setStatusMsg('প্রসেসিং স্থগিত: আপনার ক্রেডিট শেষ হয়েছে।');
        showNotification('ক্রেডিট শেষ!', 'আপনার ক্রেডিট শেষ হয়েছে। আনলিমিটেড প্রসেসিং পেতে ২০০ টাকায় সাবস্ক্রিপশন নিন।', 'warning');
        return;
    }

    const now = Date.now();
    const currentSession = getUsageSessionId();

    // 1. Calculate active key assignments across all items
    const activeKeyIds = new Set<string>(
        items.filter(i => (i.status === 'processing' || i.status === 'compressing') && !!i.assignedKeyId).map(i => i.assignedKeyId!)
    );
    // Track keys that are busy or dispatched during this tick
    const busyKeyIds = new Set<string>(Array.from(activeKeyIds));

    // 2. Identify Pending Items for both stages concurrently
    // Stage 1 (Title/Keywords): items pending with thumbnail that have no title yet (skipped if onlyCategory is on)
    const pendingTitleItems = config.onlyCategory
      ? []
      : items.filter(i => i.status === 'pending' && !i.title && i.thumb);
    // Stage 2 (Category):
    // In normal mode: items pending that HAVE title/keywords but NO category yet
    // In onlyCategory mode: items pending that have NO category yet (title and keywords are untouched)
    const pendingCategoryItems = config.onlyCategory
      ? items.filter(i => i.status === 'pending' && !i.category && (i.thumb || i.title))
      : items.filter(i => i.status === 'pending' && i.title && !i.category);

    const isProcessingTitle = !config.onlyCategory && items.some(i => (i.status === 'processing' || i.status === 'compressing') && !i.title);
    const isProcessingCategory = items.some(i => (i.status === 'processing' || i.status === 'compressing') && (config.onlyCategory ? !i.category : (i.title && !i.category)));

    // If both queues are empty
    if (pendingTitleItems.length === 0 && pendingCategoryItems.length === 0) {
        if (!isProcessingTitle && !isProcessingCategory) {
            const hasCompressing = items.some(i => i.status === 'compressing');
            if (hasCompressing) {
                setStatusMsg('Preparing images...');
                return;
            }
            setIsProcessing(false);
            const allDone = items.length > 0 && items.every(i => i.status === 'done');
            if (allDone) {
                setStatusMsg(config.onlyCategory ? 'Category processing complete.' : 'Processing complete.');
                playSuccessSound();
                confetti({
                    particleCount: 150,
                    spread: 80,
                    origin: { y: 0.6 },
                    colors: ['#a855f7', '#d946ef', '#10b981', '#3b82f6', '#f59e0b']
                });
                if (config.autoExport) {
                    handleExport();
                } else {
                    showNotification('Processing Complete', config.onlyCategory ? 'All categories have been generated successfully.' : 'All items have been processed successfully.', 'success');
                }
            } else {
                const missingBlobs = items.some(i => i.status === 'pending' && !i.thumb && !i.title);
                if (missingBlobs) {
                    setStatusMsg('Stopped. Some pending items are missing image data. Please re-upload them.');
                    showNotification('Processing Stopped', 'Some pending items are missing image data.', 'warning');
                } else {
                    setStatusMsg('Processing stopped (some items failed or hit limits).');
                    showNotification('Processing Stopped', 'Some items failed or hit API limits.', 'warning');
                }
            }
        } else {
            const titleCount = config.onlyCategory ? 0 : items.filter(i => (i.status === 'processing' || i.status === 'compressing') && !i.title).length;
            const catCount = items.filter(i => i.status === 'processing' && (config.onlyCategory ? !i.category : (i.title && !i.category))).length;
            if (titleCount > 0 && catCount > 0) {
                setStatusMsg(`Pipeline active: ${titleCount} generating Title/Keywords, ${catCount} generating Category...`);
            } else if (titleCount > 0) {
                setStatusMsg(`Generating Title/Keywords for ${titleCount} items...`);
            } else if (catCount > 0) {
                setStatusMsg(`Generating Categories for ${catCount} items...`);
            }
        }
        return;
    }

    // 3. Validate API keys and session limits
    const validKeys = keys.filter(k => {
        // Exclude keys banned for this session (Central excludes at 2 failures; Local excludes at 5 consecutive errors)
        if (performanceStats.isKeyExcludedForSession(k.id)) {
            return false;
        }
        if (config.apiMode === 'central' && k.errorCount >= 2) {
            return false;
        }
        if (config.apiMode === 'local' && k.errorCount >= 20) {
            return false;
        }

        const usage = (k.usage && k.usage.date === currentSession) ? k.usage : createEmptyUsage(currentSession);
        
        const u = {
            flash: Number(usage.flash || 0),
            lite: Number(usage.lite || 0),
            flash_3: Number(usage.flash_3 || 0),
            flash_3_1_lite: Number(usage.flash_3_1_lite || 0),
            flash_3_5_lite: Number(usage.flash_3_5_lite || 0),
            flash_3_6: Number(usage.flash_3_6 || 0),
            flash_3_8: Number(usage.flash_3_8 || 0),
            flash_4_hydrogen: Number(usage.flash_4_hydrogen || 0)
        };

        if (config.model === 'turbo') {
            return (
              (u.flash_3_1_lite < 10000) ||
              (u.flash_3_5_lite < 10000) ||
              (u.lite < 10000) ||
              (u.flash < 10000) ||
              (u.flash_3 < 10000) ||
              (u.flash_3_6 < 10000) ||
              (u.flash_3_8 < 10000) ||
              (u.flash_4_hydrogen < 10000)
            );
        } else if (config.model === 'gemini-4-hydrogen') {
            return u.flash_4_hydrogen < 10000;
        } else if (config.model === 'gemini-3.8-flash') {
            return u.flash_3_8 < 10000;
        } else if (config.model === 'gemini-3.6-flash') {
            return u.flash_3_6 < 10000;
        } else if (config.model === 'gemini-3.5-flash-lite') {
            return u.flash_3_5_lite < 10000;
        } else if (config.model.includes('gemini-3.1-flash-lite')) {
            return u.flash_3_1_lite < 10000;
        } else if (config.model.includes('gemini-3-flash')) {
            return u.flash_3 < 10000;
        } else if (config.model.includes('gemini-2.5-flash-lite')) {
            return u.lite < 10000;
        } else if (config.model.includes('gemini-2.5-flash')) {
            return u.flash < 10000;
        }
        return true;
    });
    
    if (validKeys.length === 0) {
        const totalKeys = keys.length;
        if (config.apiMode === 'central') {
            if (totalKeys === 0) {
                setStatusMsg("Connecting to Central API pool...");
                fetchCentralKeysPool().then(pool => {
                    if (!pool || pool.length === 0) {
                        setStatusMsg("No Central API keys available in the central pool. Please add an API key.");
                        setIsProcessing(false);
                    }
                }).catch(() => {
                    setStatusMsg("Could not connect to Central API pool. Please check your internet connection.");
                    setIsProcessing(false);
                });
            } else if (centralPoolHasMoreRef.current) {
                setStatusMsg("Loading next batch of best Central API keys...");
                if (!isReplenishingCentralRef.current) {
                    replenishCentralKeysPool(5);
                }
            } else {
                setStatusMsg("All loaded Central API keys reached failure/safety limits. Click Reset All to retry.");
                setIsProcessing(false);
            }
        } else if (totalKeys > 0) {
            setStatusMsg("All keys have high error counts or hit safety limits.");
            setIsProcessing(false);
        } else {
            setStatusMsg("No API keys configured.");
            setIsProcessing(false);
        }
        return;
    }

    // Sort queue items if prioritizeFastest is on
    if (config.prioritizeFastest) {
        let totalMs = 0;
        logs.forEach(l => totalMs += l.durationMs);
        let totalDoneBytes = 0;
        items.forEach(i => {
            if (i.status === 'done') totalDoneBytes += i.size;
        });
        const msPerByte = (totalDoneBytes > 0 && totalMs > 0) ? (totalMs / totalDoneBytes) : 1;
        pendingTitleItems.sort((a, b) => (a.size * msPerByte) - (b.size * msPerByte));
        pendingCategoryItems.sort((a, b) => (a.size * msPerByte) - (b.size * msPerByte));
    }

    // 4. GLOBAL WORK QUEUE & BIDIRECTIONAL FALLBACK
    const batchSize = config.batchSize || 1;
    const titleQueue = [...pendingTitleItems].sort((a, b) => a.attempts - b.attempts);
    const categoryQueue = [...pendingCategoryItems].sort((a, b) => a.attempts - b.attempts);

    // Prioritize keys according to speed, health, and session fairness (best central keys stay ranked first)
    const prioritizedValidKeys = performanceStats.prioritizeApiKeys(validKeys, config.apiMode || 'local');

    const titlePoolSize = prioritizedValidKeys.length > 1 ? Math.ceil(prioritizedValidKeys.length / 2) : prioritizedValidKeys.length;
    const titleKeyIds = new Set(prioritizedValidKeys.slice(0, titlePoolSize).map(k => k.id));

    const validKeyIdsSet = new Set(validKeys.map(k => k.id));
    const readyIdleKeyCount = prioritizedValidKeys.filter(
        k => !busyKeyIds.has(k.id) && !keyClaimLockRef.current.has(k.id) && (!k.cooldownUntil || k.cooldownUntil <= now)
    ).length;

    const getBatch = (queue: ProcessingItem[], keyObj: ApiKey): ProcessingItem[] => {
        const batch: ProcessingItem[] = [];
        let itemIndex = 0;
        while (batch.length < batchSize && itemIndex < queue.length) {
            const candidate = queue[itemIndex];
            if (candidate.retryAfter && candidate.retryAfter > now) {
                itemIndex++;
                continue;
            }
            if (taskClaimLockRef.current.has(candidate.id)) {
                itemIndex++;
                continue;
            }
            // Prevent permanent deadlock if failedKeyIds already blocked every currently valid key
            const blockedAllValidKeys = validKeys.length > 0 && validKeys.every(vk => candidate.failedKeyIds.includes(vk.id));
            if (blockedAllValidKeys) {
                candidate.failedKeyIds = [];
                setItems(prev => prev.map(p => p.id === candidate.id ? { ...p, failedKeyIds: [] } : p));
            }
            if (!candidate.failedKeyIds.some(fid => validKeyIdsSet.has(fid)) || !candidate.failedKeyIds.includes(keyObj.id)) {
                batch.push(candidate);
                queue.splice(itemIndex, 1);
            } else {
                itemIndex++;
            }
        }
        return batch;
    };

    // 5. DISPATCH LOOP (MAXIMUM UTILIZATION WITH FASTEST KEYS FIRST)
    let dispatchedThisTick = 0;
    for (const keyObj of prioritizedValidKeys) {
        if (busyKeyIds.has(keyObj.id) || keyClaimLockRef.current.has(keyObj.id)) continue;
        if (keyObj.cooldownUntil && keyObj.cooldownUntil > now) continue;

        const isTitlePrimary = titleKeyIds.has(keyObj.id);

        // Try Primary Queue first
        if (isTitlePrimary && titleQueue.length > 0) {
            const batch = getBatch(titleQueue, keyObj);
            if (batch.length > 0) {
                busyKeyIds.add(keyObj.id);
                dispatchedThisTick++;
                startBatchProcessing(batch, keyObj);
                continue;
            }
        } else if (!isTitlePrimary && categoryQueue.length > 0) {
            const batch = getBatch(categoryQueue, keyObj);
            if (batch.length > 0) {
                busyKeyIds.add(keyObj.id);
                dispatchedThisTick++;
                startCategoryBatchProcessing(batch, keyObj);
                continue;
            }
        }

        // Try Secondary (Fallback) Queue if Primary was empty or exhausted
        if (isTitlePrimary && categoryQueue.length > 0) {
            const batch = getBatch(categoryQueue, keyObj);
            if (batch.length > 0) {
                busyKeyIds.add(keyObj.id);
                dispatchedThisTick++;
                startCategoryBatchProcessing(batch, keyObj);
                continue;
            }
        } else if (!isTitlePrimary && titleQueue.length > 0) {
            const batch = getBatch(titleQueue, keyObj);
            if (batch.length > 0) {
                busyKeyIds.add(keyObj.id);
                dispatchedThisTick++;
                startBatchProcessing(batch, keyObj);
                continue;
            }
        }
    }

    // Deadlock breaker: if idle keys exist and pending items exist with no retryAfter yet nothing dispatched, clear stale failedKeyIds
    if (dispatchedThisTick === 0 && readyIdleKeyCount > 0 && busyKeyIds.size === 0) {
        const readyPending = [...pendingTitleItems, ...pendingCategoryItems].some(i => (!i.retryAfter || i.retryAfter <= now) && i.failedKeyIds.length > 0);
        if (readyPending) {
            setItems(prev => prev.map(p => p.status === 'pending' && p.failedKeyIds.length > 0 ? { ...p, failedKeyIds: [], retryAfter: undefined } : p));
        }
    }

    // 5.5 DYNAMIC FAST TASK REASSIGNMENT & OUTLIER MITIGATION (ALL MODES)
    // If any running task is a stalled/slow outlier, abort it so it doesn't block processing,
    // exclude local key for session if slow, and reassign items to an available faster worker key.
    const idleKeys = prioritizedValidKeys.filter(k => 
        !busyKeyIds.has(k.id) && 
        (!k.cooldownUntil || k.cooldownUntil <= now) &&
        k.errorCount < 20
    );

    if (idleKeys.length > 0) {
        // Find all active assignments that are stalled outliers
        const stalledAssignments: ActiveCentralAssignment[] = [];
        activeCentralAssignmentsRef.current.forEach(assignment => {
            if (isCentralTaskStalled(assignment, now)) {
                stalledAssignments.push(assignment);
            }
        });

        // Sort stalled assignments by longest running first
        stalledAssignments.sort((a, b) => (now - b.startTime) - (now - a.startTime));

        for (const stalled of stalledAssignments) {
            if (idleKeys.length === 0) break;

            // Find an available key that is DIFFERENT from the currently assigned slow key
            const availableKeyIndex = idleKeys.findIndex(k => k.id !== stalled.keyId);
            if (availableKeyIndex === -1) continue;

            const availableKey = idleKeys[availableKeyIndex];

            // Check items associated with this stalled assignment
            const stalledItems = items.filter(i => stalled.itemIds.includes(i.id) && (i.status === 'processing' || i.status === 'compressing'));
            if (stalledItems.length === 0) continue;

            // Check reassignments count threshold (max 2 reassignments to prevent ping-pong)
            const canReassign = stalledItems.every(i => {
                const meta = itemAssignmentMapRef.current.get(i.id);
                return (meta?.reassignmentsCount || 0) < 2;
            });
            if (!canReassign) continue;

            // Remove the chosen key from idle keys and add to busy
            idleKeys.splice(availableKeyIndex, 1);
            busyKeyIds.add(availableKey.id);

            // 1. Mark old assignment as reassigned and abort safely
            stalled.reassigned = true;
            try {
                stalled.abortController.abort();
            } catch (e) {}

            const elapsedSec = Math.round((now - stalled.startTime) / 1000);

            // 2. Release locks owned by the stalled assignment on old key and items
            if (keyClaimLockRef.current.get(stalled.keyId) === stalled.assignmentId) {
                keyClaimLockRef.current.delete(stalled.keyId);
            }
            for (const item of stalledItems) {
                if (taskClaimLockRef.current.get(item.id) === stalled.assignmentId) {
                    taskClaimLockRef.current.delete(item.id);
                }
                const prevMeta = itemAssignmentMapRef.current.get(item.id);
                itemAssignmentMapRef.current.set(item.id, {
                    assignmentId: '',
                    reassignmentsCount: (prevMeta?.reassignmentsCount || 0) + 1
                });
            }

            // 3. Update status message and notify user of smart speed optimization
            setStatusMsg(`Speed optimization: Reassigned slow task (${stalled.keyLabel} [${elapsedSec}s] ➔ ${availableKey.label})`);

            // 4. Dispatch immediately to the available faster worker
            if (stalled.stage === 'category') {
                startCategoryBatchProcessing(stalledItems, availableKey);
            } else {
                startBatchProcessing(stalledItems, availableKey);
            }
        }
    }

    // 6. Status Message if no requests active and waiting on cooldowns
    const totalActive = items.filter(i => (i.status === 'processing' || i.status === 'compressing')).length;
    if (totalActive === 0 && busyKeyIds.size === 0) {
        const cooldownKeys = validKeys.filter(k => k.cooldownUntil && k.cooldownUntil > now);
        if (cooldownKeys.length > 0) {
            const minWait = Math.min(...cooldownKeys.map(k => k.cooldownUntil! - now));
            setStatusMsg(`Waiting for API keys cooldown (${Math.ceil(minWait/1000)}s)...`);
        } else {
            setStatusMsg("Waiting for available keys...");
        }
    } else {
        const activeTitle = config.onlyCategory ? 0 : items.filter(i => (i.status === 'processing' || i.status === 'compressing') && !i.title).length;
        const activeCat = items.filter(i => i.status === 'processing' && (config.onlyCategory ? !i.category : (i.title && !i.category))).length;
        if (activeTitle > 0 && activeCat > 0) {
            setStatusMsg(`Pipeline active: ${activeTitle} in Title/Keywords, ${activeCat} in Category...`);
        } else if (activeTitle > 0) {
            setStatusMsg(`Generating Title/Keywords for ${activeTitle} items...`);
        } else if (activeCat > 0) {
            setStatusMsg(`Generating Categories for ${activeCat} items...`);
        }
    }
    } finally {
        schedulerRunningRef.current = false;
        if (scheduleAgainRef.current) {
            scheduleAgainRef.current = false;
            setTimeout(() => setTick(t => t + 1), 0);
        }
    }
  }, [items, keys, isProcessing, config.concurrency, config.batchSize, tick]);

  // Auto retry failed items every 20 seconds while batch is running
  useEffect(() => {
      if (!isProcessing) return;
      const interval = setInterval(() => {
          setItems(prev => {
              let changed = false;
              const newItems = prev.map(p => {
                  if (p.status === 'error' || (p.status === 'pending' && p.attempts > 3)) {
                      changed = true;
                      return {
                          ...p,
                          status: 'pending',
                          errorMsg: undefined,
                          assignedKeyId: undefined,
                          failedKeyIds: p.errorMsg?.includes('All API keys') ? [] : p.failedKeyIds,
                          attempts: 0,
                          retryAfter: undefined
                      };
                  }
                  return p;
              });
              return changed ? newItems : prev;
          });
      }, 20000);
      return () => clearInterval(interval);
  }, [isProcessing]);

  // Autonomous Watchdog & Dynamic Outlier Checker:
  // Detects and auto-repairs any stuck tasks, zombie items, or deadlocks without requiring reload
  useEffect(() => {
    if (!isProcessing) return;

    const watchdogInterval = setInterval(() => {
      const now = Date.now();
      let needsTick = false;

      // 1. Gather all item IDs & active assignment IDs currently claimed by alive, in-flight assignments
      const activeItemIds = new Set<string>();
      const activeAssignmentIds = new Set<string>();
      activeCentralAssignmentsRef.current.forEach(assignment => {
        if (!assignment.completed && !assignment.reassigned) {
          activeAssignmentIds.add(assignment.assignmentId);
          assignment.itemIds.forEach(id => activeItemIds.add(id));
        }
      });

      // 2. Identify in-flight assignments that are frozen / stalled (elapsed > 25s)
      const frozenAssignmentIds: string[] = [];
      activeCentralAssignmentsRef.current.forEach((assignment, id) => {
        if (!assignment.completed && !assignment.reassigned) {
          const elapsed = now - assignment.startTime;
          if (elapsed > 25000) {
            frozenAssignmentIds.push(id);
          }
        }
      });

      if (frozenAssignmentIds.length > 0) {
        frozenAssignmentIds.forEach(id => {
          const frozen = activeCentralAssignmentsRef.current.get(id);
          if (frozen) {
            try { frozen.abortController.abort(); } catch {}
            if (keyClaimLockRef.current.get(frozen.keyId) === id) {
              keyClaimLockRef.current.delete(frozen.keyId);
            }
            frozen.itemIds.forEach(itemId => {
              if (taskClaimLockRef.current.get(itemId) === id) {
                taskClaimLockRef.current.delete(itemId);
              }
              itemAssignmentMapRef.current.delete(itemId);
              activeItemIds.delete(itemId);
            });
            activeCentralAssignmentsRef.current.delete(id);
            activeAssignmentIds.delete(id);

            // Record timeout failure on the hanging key so Watchdog doesn't loop on the exact same frozen key
            const isFrozenCentral = frozen.apiType === 'central';
            performanceStats.recordExecution({
              modelId: config.model,
              keyId: frozen.keyId,
              keyLabel: frozen.keyLabel,
              apiType: isFrozenCentral ? 'central' : 'local',
              durationMs: now - frozen.startTime,
              itemCount: frozen.itemIds.length,
              success: false,
              errorMsg: 'TIMEOUT: Assignment froze >25s'
            });
            setKeys(prevKeys => prevKeys.map(k =>
              k.id === frozen.keyId
                ? { ...k, errorCount: k.errorCount + 1, cooldownUntil: now + 15000 }
                : k
            ));
            if (isFrozenCentral) {
              reportCentralFailureAndCheckReplenish(frozen.keyId, 'TIMEOUT: Request froze >25s', true);
            }
          }
        });
        needsTick = true;
      }

      // 3. Auto-heal any ghost items marked 'processing' that have NO active in-flight task
      setItems(prev => {
        let repaired = false;
        const updated = prev.map(item => {
          if (item.status === 'processing' && !activeItemIds.has(item.id)) {
            repaired = true;
            taskClaimLockRef.current.delete(item.id);
            return {
              ...item,
              status: 'pending' as const,
              assignedKeyId: undefined,
              progressMsg: undefined,
              retryAfter: undefined
            };
          }
          return item;
        });
        if (repaired) {
          needsTick = true;
          return updated;
        }
        return prev;
      });

      // 4. Release orphan taskClaimLockRef and keyClaimLockRef entries
      taskClaimLockRef.current.forEach((ownerAssignmentId, lockedItemId) => {
        const item = itemsRef.current.find(i => i.id === lockedItemId);
        if (!activeAssignmentIds.has(ownerAssignmentId) || !item || (item.status !== 'processing' && item.status !== 'compressing')) {
          taskClaimLockRef.current.delete(lockedItemId);
          needsTick = true;
        }
      });

      keyClaimLockRef.current.forEach((ownerAssignmentId, lockedKeyId) => {
        if (!activeAssignmentIds.has(ownerAssignmentId)) {
          keyClaimLockRef.current.delete(lockedKeyId);
          needsTick = true;
        }
      });

      // 5. Check outlier tasks for fast worker reassignments
      activeCentralAssignmentsRef.current.forEach(assignment => {
        if (isCentralTaskStalled(assignment, now)) {
          needsTick = true;
        }
      });

      if (needsTick) {
        setTick(t => t + 1);
      }
    }, 1500);

    return () => clearInterval(watchdogInterval);
  }, [isProcessing]);

  // --- SAVE PROJECT ---
  const handleSaveProject = async () => {
    if (items.length === 0) return;
    try {
        await saveProject(items);
        setLastAutoSave(new Date());
        setStatusMsg("Project saved successfully.");
        const btn = document.getElementById('save-btn');
        if (btn) {
            const originalText = btn.innerText;
            btn.innerText = "Saved!";
            btn.classList.add('bg-emerald-600', 'text-white');
            setTimeout(() => {
                btn.innerText = originalText;
                btn.classList.remove('bg-emerald-600', 'text-white');
            }, 2000);
        }
    } catch (error) {
        console.error("Save failed", error);
        setStatusMsg("Failed to save project.");
        showNotification("Save Failed", "Failed to save project. Storage might be full.", "error");
    }
  };

  const handleClear = async () => {
      if (window.confirm('Are you sure you want to clear all items and delete the saved project?')) {
          setIsProcessing(false);
          activeCentralAssignmentsRef.current.forEach(a => {
              try { a.abortController.abort(); } catch (e) {}
          });
          activeCentralAssignmentsRef.current.clear();
          setElapsedMs(0);
          sessionRequestCountRef.current = 0;
          localStorage.setItem('sessionReqCount', '0');
          setItems([]);
          setStatusMsg("Clearing project...");
          try {
              await clearProject();
              setStatusMsg("Project cleared.");
          } catch (e) {
              setStatusMsg("Items cleared, but storage cleanup had issues.");
          }
      }
  };

  const handleStartStop = async () => {
      if (!userData) {
          navigate('/login');
          return;
      }

      const isExpired = isUserPlanExpired(userData);

      if (isExpired) {
          showNotification(
              'প্ল্যানের মেয়াদ শেষ!',
              'আপনার ১ মাসের আনলিমিটেড সাবস্ক্রিপশনের মেয়াদ শেষ হয়েছে এবং ক্রেডিট শূন্য (০) হয়েছে। প্রসেসিং চালিয়ে যেতে দয়া করে প্ল্যান রিনিউ করুন (৳২০০/মাস)।',
              'warning'
          );
          navigate('/pricing');
          return;
      }

      if (!userData.unlimited && (userData.credits ?? 0) <= 0) {
          showNotification(
              'ট্রায়াল ক্রেডিট শেষ!',
              'আপনার ১০টি ফ্রি ট্রায়াল ক্রেডিট শেষ হয়েছে। আনলিমিটেড প্রসেসিং চালিয়ে যেতে ২০০ টাকায় সাবস্ক্রিপশন নিন।',
              'warning'
          );
          navigate('/pricing');
          return;
      }

      if (isProcessing) {
          setIsProcessing(false);
          activeCentralAssignmentsRef.current.forEach(a => {
              try { a.abortController.abort(); } catch (e) {}
          });
          activeCentralAssignmentsRef.current.clear();
          keyClaimLockRef.current.clear();
          taskClaimLockRef.current.clear();
          itemAssignmentMapRef.current.clear();
          setItems(prev => prev.map(p => {
              if (p.status === 'processing' || p.status === 'compressing') {
                  return { ...p, status: 'pending', assignedKeyId: undefined, progressMsg: undefined };
              }
              return p;
          }));
          setStatusMsg("Processing paused.");
          return;
      }
      
      if ("Notification" in window && Notification.permission === "default") {
          Notification.requestPermission();
      }
      
      let activeKeys = keys;
      if (config.apiMode === 'central') {
          const activeCentralNonExcluded = activeKeys.filter(
              k => k.errorCount < 2 && !performanceStats.isKeyExcludedForSession(k.id)
          );
          if (activeCentralNonExcluded.length === 0) {
              setStatusMsg("Loading best Central API keys...");
              activeKeys = await fetchCentralKeysPool(activeKeys.length > 0);
          }
          if (activeKeys.length === 0) {
              setStatusMsg("No Central API keys available in server pool. Please add a key or try again.");
              return;
          }
      } else {
          if (activeKeys.length === 0) {
              setStatusMsg("No API keys configured. Please add keys first.");
              return;
          }
      }

      setStatusMsg("Validating API keys...");
      let hasValidKey = false;
      const keysToTest = activeKeys.filter(k =>
          config.apiMode === 'central'
              ? (k.errorCount < 2 && !performanceStats.isKeyExcludedForSession(k.id))
              : k.errorCount < 20
      );
      
      if (keysToTest.length === 0) {
          setStatusMsg("All configured keys have hit safety limits.");
          return;
      }

      const keysToCheck = keysToTest.slice(0, 5);
      if (keysToCheck.some(k => config.apiMode === 'central' || k.key.startsWith('central-') || !k.key.startsWith('AIza'))) {
          hasValidKey = true;
      } else {
          try {
              await Promise.any(
                  keysToCheck.map(async (key) => {
                      const res = await fetch(
                          `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key.key)}`,
                          { signal: AbortSignal.timeout(4000) }
                      );
                      if (!res.ok) throw new Error('Invalid key');
                      return true;
                  })
              );
              hasValidKey = true;
          } catch {
              hasValidKey = false;
          }
      }

      if (!hasValidKey) {
          if (config.apiMode === 'central' && activeKeys.length > 0) {
              hasValidKey = true;
          } else {
              setStatusMsg("No valid API keys found. Please check your keys.");
              return;
          }
      }

      // Sanitize locks and reset any leftover stuck processing items so starting/resuming always works without reload
      keyClaimLockRef.current.clear();
      taskClaimLockRef.current.clear();
      activeCentralAssignmentsRef.current.clear();
      itemAssignmentMapRef.current.clear();
      setItems(prev => prev.map(p => {
          if (p.status === 'processing' || p.status === 'compressing') {
              return { ...p, status: 'pending', assignedKeyId: undefined, progressMsg: undefined, retryAfter: undefined, failedKeyIds: [] };
          }
          return { ...p, retryAfter: undefined, failedKeyIds: [] };
      }));
      setIsProcessing(true);
      setStatusMsg("Starting processing...");
      setTick(t => t + 1);
  };
  
  const handleClearHistory = () => {
      if (window.confirm('Clear export history?')) {
          setHistory([]);
          localStorage.removeItem(STORAGE_HISTORY);
      }
  };

  const allDone = items.length > 0 && items.every(i => i.status === 'done');
  const doneCount = items.filter(i => i.status === 'done').length;
  const progressScore = items.reduce((acc, item) => {
      let score = 0;
      if (config.onlyCategory) {
          if (item.status === 'done' || item.category) score += 1;
      } else {
          if (item.title || item.status === 'done' || item.category) score += 0.5;
          if (item.status === 'done' || item.category) score += 0.5;
      }
      return acc + score;
  }, 0);
  const queueProgressPercent = items.length > 0 ? Math.round((progressScore / items.length) * 100) : 0;
  const errorCount = items.filter(i => i.status === 'error' || (i.status === 'pending' && i.attempts > 3)).length;
  const hasPartialData = doneCount > 0 && !allDone;

  let estimatedTimeNode: React.ReactNode = null;
  if (isProcessing && etaEndTime) {
      const msLeft = Math.max(0, etaEndTime - Date.now());
      const totalSeconds = Math.ceil(msLeft / 1000);
      const m = Math.floor(totalSeconds / 60);
      const s = totalSeconds % 60;
      estimatedTimeNode = (
          <span className="inline-flex items-center text-purple-400">
             <svg className="w-3.5 h-3.5 mr-1 hourglass-anim" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 22h14"/><path d="M5 2h14"/><path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22"/><path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2"/></svg>
             Estimated Time: {m > 0 ? `${m}m ` : ''}{s}s
          </span>
      );
  }

  let elapsedTimeNode: React.ReactNode = null;
  if (elapsedMs > 0) {
      const elapsedSecs = Math.floor(elapsedMs / 1000);
      const m = Math.floor(elapsedSecs / 60);
      const s = elapsedSecs % 60;
      elapsedTimeNode = (
          <span className="inline-flex items-center text-slate-400">
             <svg className="w-3.5 h-3.5 mr-1" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
             Elapsed Time: {m > 0 ? `${m}m ` : ''}{s}s
          </span>
      );
  }

  // --- GLOBAL KEYBOARD SHORTCUTS ---
  const handlersRef = useRef({ handleSaveProject, handleExport, handleStartStop, handleClear, doneCount: items.filter(i => i.status === 'done').length });
  useEffect(() => {
    handlersRef.current = { handleSaveProject, handleExport, handleStartStop, handleClear, doneCount: items.filter(i => i.status === 'done').length };
  });

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore if typing in input or textarea
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        document.getElementById('fileInput')?.click();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        handlersRef.current.handleSaveProject();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        if (handlersRef.current.doneCount > 0) {
            handlersRef.current.handleExport();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        handlersRef.current.handleStartStop();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'Backspace' || e.key === 'Delete')) {
        e.preventDefault();
        handlersRef.current.handleClear();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);


  let fastestTitleModel = '';
  let fastestCategoryModel = '';
  let titleLatency = 0;
  let categoryLatency = 0;
  let titleSamples = 0;
  let categorySamples = 0;

  if (config.model === 'turbo') {
     const tModel = getBestTurboModel(turboTitleStatsRef);
     const cModel = getBestTurboModel(turboCategoryStatsRef);
     fastestTitleModel = MODELS.find(m => m.id === tModel)?.name || tModel;
     fastestCategoryModel = MODELS.find(m => m.id === cModel)?.name || cModel;
     
     const tStat = turboTitleStatsRef.current[tModel];
     if (tStat && tStat.latencies.length > 0) {
        const recent = tStat.latencies.slice(-5);
        titleLatency = recent.reduce((a,b)=>a+b,0)/recent.length;
        titleSamples = tStat.latencies.length;
     }
     
     const cStat = turboCategoryStatsRef.current[cModel];
     if (cStat && cStat.latencies.length > 0) {
        const recent = cStat.latencies.slice(-5);
        categoryLatency = recent.reduce((a,b)=>a+b,0)/recent.length;
        categorySamples = cStat.latencies.length;
     }
  }

  return (
    <>
      <style>{`
        @keyframes hourglass-flip {
          0% { transform: rotate(0deg); }
          40% { transform: rotate(180deg); }
          100% { transform: rotate(180deg); }
        }
        .hourglass-anim {
          animation: hourglass-flip 2s ease-in-out infinite;
        }
      `}</style>
    <motion.div 
      initial={{ opacity: 0, x: -20 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: 20 }}
      transition={{ duration: 0.3 }}
      className="h-full w-full flex overflow-hidden"
    >
      
      <Sidebar 
         keys={keys}
         localKeys={localKeys}
         setLocalKeys={setLocalKeys}
         setKeys={setKeys}
         config={config}
         setConfig={setConfig}
         isProcessing={isProcessing}
         onStartStop={handleStartStop}
         hasItems={items.length > 0}
         models={MODELS}
         modelStats={perfModelStats}
         history={history}
         onViewStats={() => setShowStats(true)}
         onClearHistory={handleClearHistory}
         onResetUsage={handleResetUsage}
         onResetAll={handleResetAllUsage}
         onShowToast={showNotification}
         onRefreshCentralKeys={handleRefreshCentralKeys}
      />

      <main 
        className="flex-1 flex flex-col h-full overflow-hidden relative pt-4"
      >
        <div className="h-1.5 bg-slate-900 w-full shrink-0 z-50 relative flex items-center">
           <div 
               style={{ 
                  width: `${items.length ? (
                      (config.onlyCategory
                        ? (items.filter(i => i.category && i.status === 'done').length)
                        : ((items.filter(i => i.title && i.keywords).length * 0.5) + 
                           (items.filter(i => i.category && i.status === 'done').length * 0.5))) / items.length
                  ) * 100 : 0}%` 
               }}
               className="h-full bg-gradient-to-r from-purple-500 via-fuchsia-500 to-emerald-500 transition-all duration-300 ease-out shadow-[0_0_15px_rgba(168,85,247,0.5)]"
           />
           {items.length > 0 && (
             <div 
               className="absolute transition-all duration-300 ease-out flex flex-col items-center justify-center -translate-x-1/2"
               style={{ 
                  left: `${items.length ? (
                      (config.onlyCategory
                        ? (items.filter(i => i.category && i.status === 'done').length)
                        : ((items.filter(i => i.title && i.keywords).length * 0.5) + 
                           (items.filter(i => i.category && i.status === 'done').length * 0.5))) / items.length
                  ) * 100 : 0}%` 
               }}
             >
               <div className="bg-slate-950 rounded-full p-0.5">
                 <Cat 
                   className={`w-6 h-6 ${isProcessing ? 'animate-bounce' : ''}`} 
                   style={{ 
                     color: `hsl(${Math.round((items.filter(i => i.status === 'done').length / items.length) * 120)}, 80%, 60%)`,
                     filter: `drop-shadow(0 0 8px hsl(${Math.round((items.filter(i => i.status === 'done').length / items.length) * 120)}, 80%, 60%))`,
                     fill: '#020617' // Extra mask for internal transparency
                   }}
                 />
               </div>
             </div>
           )}
        </div>

        <div className="p-8 border-b border-white/5 flex items-center justify-between bg-slate-950/50 backdrop-blur-md z-30">
           <div>
             <h2 className="text-xl font-bold text-white flex items-center gap-2">
               Queue
               <div className="relative group flex items-center">
                 <svg className="w-4 h-4 text-slate-500 hover:text-slate-300 transition-colors cursor-help" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"></circle><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>
                 <div className="absolute hidden group-hover:block top-full mt-2 left-0 md:left-0 w-64 p-3 bg-slate-800 border border-slate-700 rounded-xl shadow-xl text-xs text-slate-300 z-50 pointer-events-none">
                   <p className="font-bold text-white mb-2 pb-1 border-b border-slate-700">Keyboard Shortcuts</p>
                   <div className="flex justify-between mb-1"><span>Upload</span><kbd className="font-mono bg-slate-950 border border-slate-700 px-1.5 py-0.5 rounded text-[10px] text-slate-300 shadow-sm">Ctrl+O</kbd></div>
                   <div className="flex justify-between mb-1"><span>Save Project</span><kbd className="font-mono bg-slate-950 border border-slate-700 px-1.5 py-0.5 rounded text-[10px] text-slate-300 shadow-sm">Ctrl+S</kbd></div>
                   <div className="flex justify-between mb-1"><span>Export CSV</span><kbd className="font-mono bg-slate-950 border border-slate-700 px-1.5 py-0.5 rounded text-[10px] text-slate-300 shadow-sm">Ctrl+E</kbd></div>
                   <div className="flex justify-between mb-1"><span>Start / Stop</span><kbd className="font-mono bg-slate-950 border border-slate-700 px-1.5 py-0.5 rounded text-[10px] text-slate-300 shadow-sm">Ctrl+Enter</kbd></div>
                   <div className="flex justify-between"><span>Clear All</span><kbd className="font-mono bg-slate-950 border border-slate-700 px-1.5 py-0.5 rounded text-[10px] text-slate-300 shadow-sm">Ctrl+Bksp</kbd></div>
                 </div>
               </div>
             </h2>
             <div className="flex flex-col text-sm text-slate-500 mt-1 gap-1">
               <div className="flex items-center gap-2 tabular-nums">
                 <span>Queue Progress: {queueProgressPercent}%</span>
               </div>
               
               
               
               <div className="flex flex-col text-[11px] font-mono tabular-nums mt-1 w-fit bg-slate-900/50 p-2 rounded border border-white/5 gap-1.5 min-h-[30px] justify-center">
                   {estimatedTimeNode && <div className="flex items-center gap-2">{estimatedTimeNode}</div>}
                   {elapsedTimeNode ? <div className="flex items-center gap-2">{elapsedTimeNode}</div> : <div className="flex items-center gap-2"><span className="inline-flex items-center text-slate-500"><svg className="w-3.5 h-3.5 mr-1.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>Elapsed Time: 0s</span></div>}
               </div>
             </div>
           </div>
           <div className="flex gap-3">
              {errorCount > 0 && (
                  <button 
                    type="button"
                    onClick={handleRetryFailed}
                    className="px-4 py-2 bg-red-500/10 hover:bg-red-500/20 text-red-400 hover:text-red-300 rounded-lg transition-all font-semibold border border-red-500/20 text-sm flex items-center gap-2"
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M1 4v6h6"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>
                    Retry Failed ({errorCount})
                  </button>
              )}

              <div className="relative flex flex-col justify-center items-center group">
                <button 
                  id="save-btn"
                  type="button"
                  onClick={handleSaveProject}
                  disabled={items.length === 0}
                  title="Save Project (Ctrl+S / Cmd+S)"
                  className="px-4 py-2 bg-slate-800 hover:bg-purple-900/40 text-slate-300 hover:text-purple-400 rounded-lg transition-all font-semibold border border-white/5 text-sm disabled:opacity-50 disabled:cursor-not-allowed relative"
                >
                  Save Project
                </button>
                {lastAutoSave && (
                  <span className="text-[10px] text-slate-500 absolute -bottom-5 whitespace-nowrap pointer-events-none opacity-80 group-hover:opacity-100 transition-opacity">
                    Last saved: {lastAutoSave.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                )}
              </div>
              
              <button
                type="button"
                onClick={() => setConfig(prev => ({ ...prev, onlyCategory: !prev.onlyCategory }))}
                title={config.onlyCategory ? "Only Category is ON (Titles & Keywords won't be generated)" : "Full Mode (Title, Keywords & Category will be generated)"}
                className={`px-3.5 py-2 rounded-lg font-bold text-xs border transition-all flex items-center gap-2 active:scale-95 shadow-sm ${
                  config.onlyCategory
                    ? 'bg-fuchsia-500/20 text-fuchsia-300 border-fuchsia-500/50 shadow-[0_0_15px_rgba(217,70,239,0.3)]'
                    : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700/80 hover:text-white'
                }`}
              >
                <span className={`w-2 h-2 rounded-full ${config.onlyCategory ? 'bg-fuchsia-400' : 'bg-slate-500'}`} />
                <span>{config.onlyCategory ? 'Only Category: ON' : 'Only Category: OFF'}</span>
              </button>

              <button
                onClick={handleStartStop}
                disabled={items.length === 0}
                title={isProcessing ? 'Stop Processing (Ctrl+Enter / Cmd+Enter)' : 'Start Processing (Ctrl+Enter / Cmd+Enter)'}
                className={`px-6 py-2 rounded-lg font-bold text-sm shadow-lg transition-all transform hover:-translate-y-0.5 active:translate-y-0 ${
                    isProcessing 
                    ? 'bg-gradient-to-r from-orange-600 to-red-600 text-white shadow-orange-900/30' 
                    : config.onlyCategory
                    ? 'bg-gradient-to-r from-fuchsia-600 to-pink-600 text-white shadow-fuchsia-900/40 hover:shadow-fuchsia-900/60'
                    : 'bg-gradient-to-r from-cyan-600 to-blue-600 text-white shadow-blue-900/30 hover:shadow-blue-900/50'
                } disabled:opacity-50 disabled:cursor-not-allowed disabled:transform-none`}
              >
                {isProcessing ? 'Stop' : 'Start'} {config.onlyCategory ? 'Category' : 'Processing'}
              </button>
              <button 
                type="button"
                onClick={handleClear}
                title="Clear All Items (Ctrl+Backspace / Cmd+Backspace)"
                className="px-4 py-2 bg-slate-800/50 hover:bg-red-900/20 text-slate-300 hover:text-red-400 rounded-lg transition-colors font-semibold border border-white/5 text-sm"
              >
                Clear All
              </button>
              <button 
                type="button"
                onClick={handleExport}
                disabled={!hasPartialData && !allDone}
                title="Export CSV (Ctrl+E / Cmd+E)"
                className={`px-4 py-2 text-white rounded-lg transition-all font-bold text-sm flex items-center gap-2
                  ${allDone 
                      ? 'bg-gradient-to-r from-emerald-600 to-emerald-500 hover:from-emerald-500 hover:to-emerald-400 shadow-[0_0_20px_rgba(16,185,129,0.3)] transform hover:-translate-y-0.5' 
                      : hasPartialData
                      ? 'bg-gradient-to-r from-amber-600 to-amber-500 hover:from-amber-500 hover:to-amber-400 shadow-[0_0_20px_rgba(245,158,11,0.3)] transform hover:-translate-y-0.5'
                      : 'bg-slate-700 opacity-50 cursor-not-allowed'}`}
              >
                {allDone ? 'Export CSV' : hasPartialData ? 'Export Partial' : 'Waiting...'}
              </button>
           </div>
        </div>

        
        {config.model === 'turbo' && (titleSamples > 0 || categorySamples > 0) && (
          <div className="bg-slate-900/50 p-4 border-b border-slate-800">
             <div className="flex items-center gap-6 max-w-7xl mx-auto flex-wrap">
                 <div className="flex items-center gap-2">
                     <div className="w-2 h-2 rounded-full bg-emerald-500" />
                     <span className="font-bold text-slate-200">Turbo Active</span>
                 </div>
                 {titleSamples > 0 && (
                     <div className="flex items-center gap-2 text-xs">
                         <span className="text-slate-500">Title Pool:</span>
                         <span className="text-purple-400 font-bold">{fastestTitleModel}</span>
                         <span className="text-slate-400 bg-slate-800 px-1.5 py-0.5 rounded">{(titleLatency / 1000).toFixed(1)}s</span>
                         <span className="text-slate-600">({titleSamples} runs)</span>
                     </div>
                 )}
                 {categorySamples > 0 && (
                     <div className="flex items-center gap-2 text-xs">
                         <span className="text-slate-500">Category Pool:</span>
                         <span className="text-purple-400 font-bold">{fastestCategoryModel}</span>
                         <span className="text-slate-400 bg-slate-800 px-1.5 py-0.5 rounded">{(categoryLatency / 1000).toFixed(1)}s</span>
                         <span className="text-slate-600">({categorySamples} runs)</span>
                     </div>
                 )}
             </div>
          </div>
        )}
        
        <AnimatePresence>
          {showToTop && !isFullscreenBatchView && (
            <motion.button
              initial={{ opacity: 0, y: -20, scale: 0.9 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -20, scale: 0.9 }}
              onClick={scrollToTop}
              className="absolute top-28 left-1/2 -translate-x-1/2 z-[60] px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700/50 shadow-2xl rounded-full text-xs font-semibold flex items-center gap-2 transition-colors backdrop-blur-md cursor-pointer"
            >
              <ArrowUp className="w-3.5 h-3.5" />
              To Top
            </motion.button>
          )}
        </AnimatePresence>

        <div 
          ref={scrollContainerRef}
          className="flex-1 overflow-y-auto p-8 custom-scrollbar scroll-smooth space-y-8 relative"
          onScroll={handleScroll}
          id="main-scroll-area"
          onWheel={() => lastUserScrollRef.current = Date.now()}
          onTouchMove={() => lastUserScrollRef.current = Date.now()}
          onMouseDown={handleMouseDown}
          onMouseLeave={(e) => {
             handleMouseUp();
             setIsDragging(false);
          }}
          onMouseUp={handleMouseUp}
          onMouseMove={handleMouseMove}
          onDragEnter={(e) => {
             e.preventDefault();
             setIsDragging(true);
          }}
          onDragOver={(e) => {
             e.preventDefault();
             setIsDragging(true);
          }}
          onDragLeave={(e) => {
             e.preventDefault();
             setIsDragging(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            handleAddFiles(e.dataTransfer.files);
          }}
        >
             <input id="fileInput" type="file" multiple accept="image/*,.eps,.svg" className="hidden" onChange={(e) => handleAddFiles(e.target.files)} />

             {items.length === 0 ? (
                 <div 
                   className={`group relative border-2 border-dashed transition-all duration-300 rounded-2xl p-6 text-center cursor-pointer overflow-hidden min-h-[160px] flex flex-col items-center justify-center ${isDragging ? 'border-purple-500 bg-purple-500/10 shadow-[0_0_30px_rgba(168,85,247,0.3)] scale-[1.01] z-10' : 'border-slate-800 hover:border-purple-500/50 bg-slate-900/30 hover:bg-slate-900/60 scale-100'}`}
                   onClick={(e) => {
                     e.stopPropagation();
                     document.getElementById('fileInput')?.click();
                   }}
                 >
                   <div className="absolute inset-0 bg-gradient-to-br from-purple-500/5 to-fuchsia-500/5 opacity-0 group-hover:opacity-100 transition-opacity duration-300" />
                   
                   <div className="relative z-10 flex items-center gap-4 text-left">
                     <div className="p-3.5 bg-slate-800/80 rounded-2xl text-purple-400 border border-white/5 shadow-lg group-hover:scale-105 transition-transform shrink-0">
                       <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M12 13v8"/>
                          <path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"/>
                          <path d="m8 17 4-4 4 4"/>
                       </svg>
                     </div>
                     <div>
                       <div className="flex items-center gap-2 mb-0.5">
                         <h3 className="text-base font-bold text-slate-100">Drop your creativity here</h3>
                         <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded-full bg-purple-500/20 text-purple-300 border border-purple-500/30">v{APP_VERSION}</span>
                       </div>
                       <p className="text-xs text-slate-400">
                         Drag & drop or click to upload images for title, keyword, & category generation.
                         <span className="text-slate-500 block text-[11px] mt-0.5 font-medium">Supports JPG, PNG, WEBP, SVG, EPS</span>
                       </p>
                     </div>
                   </div>
                 </div>
             ) : (
                 isDragging && (
                   <div className="border-2 border-dashed border-purple-500 bg-purple-500/10 rounded-xl p-4 text-center text-purple-300 font-semibold text-xs animate-pulse">
                     Drop images here to add to queue...
                   </div>
                 )
             )}

                {items.length > 0 && (
                  <div 
                    className={isFullscreenBatchView ? "fixed inset-0 z-[100] bg-slate-950 overflow-y-auto custom-scrollbar p-6 sm:p-10 space-y-6 flex flex-col animate-in fade-in duration-200" : "space-y-8"}
                    ref={isFullscreenBatchView ? fullScreenScrollRef : undefined}
                    onScroll={isFullscreenBatchView ? handleScroll : undefined}
                  >
                    {isFullscreenBatchView && (
                      <>
                        <div className="fixed top-0 left-0 right-0 h-1.5 bg-slate-900 w-full shrink-0 z-[110] flex items-center">
                           <div 
                               style={{ 
                                   width: `${items.length ? (
                                      (config.onlyCategory
                                        ? (items.filter(i => i.category && i.status === 'done').length)
                                        : ((items.filter(i => i.title && i.keywords).length * 0.5) + 
                                           (items.filter(i => i.category && i.status === 'done').length * 0.5))) / items.length
                                  ) * 100 : 0}%` 
                                }}
                               className="h-full bg-gradient-to-r from-purple-500 via-fuchsia-500 to-emerald-500 transition-all duration-300 ease-out shadow-[0_0_15px_rgba(168,85,247,0.5)]"
                           />
                           {items.length > 0 && (
                             <div 
                               className="absolute transition-all duration-300 ease-out flex flex-col items-center justify-center -translate-x-1/2"
                               style={{ 
                                   left: `${items.length ? (
                                      (config.onlyCategory
                                        ? (items.filter(i => i.category && i.status === 'done').length)
                                        : ((items.filter(i => i.title && i.keywords).length * 0.5) + 
                                           (items.filter(i => i.category && i.status === 'done').length * 0.5))) / items.length
                                  ) * 100 : 0}%` 
                                }}
                             >
                               <div className="bg-slate-950 rounded-full p-0.5">
                                 <Cat 
                                   className={`w-6 h-6 ${isProcessing ? 'animate-bounce' : ''}`} 
                                   style={{ 
                                     color: `hsl(${Math.round((items.filter(i => i.status === 'done').length / items.length) * 120)}, 80%, 60%)`,
                                     filter: `drop-shadow(0 0 8px hsl(${Math.round((items.filter(i => i.status === 'done').length / items.length) * 120)}, 80%, 60%))`,
                                     fill: '#020617' // Extra mask for internal transparency
                                   }}
                                 />
                               </div>
                             </div>
                           )}
                        </div>

                        <AnimatePresence>
                          {showToTop && (
                            <motion.button
                              initial={{ opacity: 0, y: -20, scale: 0.9 }}
                              animate={{ opacity: 1, y: 0, scale: 1 }}
                              exit={{ opacity: 0, y: -20, scale: 0.9 }}
                              onClick={scrollToTop}
                              className="fixed top-8 left-1/2 -translate-x-1/2 z-[130] px-4 py-2 bg-slate-800/90 hover:bg-slate-700 text-slate-200 border border-slate-700/50 shadow-2xl rounded-full text-xs font-semibold flex items-center gap-2 transition-colors backdrop-blur-md cursor-pointer pointer-events-auto"
                            >
                              <ArrowUp className="w-3.5 h-3.5" />
                              To Top
                            </motion.button>
                          )}
                        </AnimatePresence>
                      </>
                    )}
                    <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 bg-slate-900/50 p-3 rounded-2xl border border-slate-800 shrink-0">
                        <div className="flex gap-2 flex-wrap">
                            <button onClick={() => setFilter('all')} className={`px-4 py-1.5 rounded-lg text-sm font-semibold transition-colors ${filter === 'all' ? 'bg-purple-600 text-white' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'}`}>All</button>
                            <button onClick={() => setFilter('ongoing')} className={`px-4 py-1.5 rounded-lg text-sm font-semibold transition-colors ${filter === 'ongoing' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'}`}>On going</button>
                            <button onClick={() => setFilter('uncompleted')} className={`px-4 py-1.5 rounded-lg text-sm font-semibold transition-colors ${filter === 'uncompleted' ? 'bg-amber-600 text-white' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'}`}>Uncompleted</button>
                            <button onClick={() => setFilter('completed')} className={`px-4 py-1.5 rounded-lg text-sm font-semibold transition-colors ${filter === 'completed' ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'}`}>Completed</button>
                            <button onClick={() => setFilter('failed')} className={`px-4 py-1.5 rounded-lg text-sm font-semibold transition-colors ${filter === 'failed' ? 'bg-red-600 text-white' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'}`}>Failed</button>
                        </div>
                        <div className="flex items-center gap-3">
                            <button
                              onClick={() => setIsFullscreenBatchView(!isFullscreenBatchView)}
                              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-white rounded-lg text-xs font-bold transition-all shadow-sm flex items-center gap-1.5 active:scale-95 border border-slate-700"
                              title={isFullscreenBatchView ? "Exit Fullscreen (Esc)" : "Fullscreen Batch View (Esc to exit)"}
                            >
                              {isFullscreenBatchView ? <Minimize className="w-3.5 h-3.5" /> : <Maximize className="w-3.5 h-3.5" />}
                              <span className="hidden sm:inline">{isFullscreenBatchView ? 'Exit Fullscreen' : 'Fullscreen'}</span>
                            </button>
                            <button
                              onClick={() => document.getElementById('fileInput')?.click()}
                              className="px-3 py-1.5 bg-gradient-to-r from-purple-600 to-fuchsia-600 hover:from-purple-500 hover:to-fuchsia-500 text-white rounded-lg text-xs font-bold transition-all shadow-sm flex items-center gap-1.5 active:scale-95"
                            >
                              <Upload className="w-3.5 h-3.5" />
                              <span>Add Images</span>
                            </button>
                            <div className="flex items-center gap-2 text-xs text-slate-300 px-2 font-semibold border-l border-slate-800 pl-3">
                                <span>Total Images in Queue: <strong className="text-purple-400 font-bold text-sm">{items.length}</strong></span>
                            </div>
                        </div>
                    </div>

                    <div className={isFullscreenBatchView ? "flex-1" : ""}>
                      <ProcessingQueue 
                        items={
                          filter === 'failed' 
                            ? items.filter(i => i.status === 'error') 
                            : filter === 'uncompleted' 
                            ? items.filter(i => config.onlyCategory ? !i.category?.trim() : (!i.title?.trim() || !i.keywords?.trim() || !i.category?.trim())) 
                            : filter === 'completed'
                            ? items.filter(i => config.onlyCategory ? (i.status === 'done' || Boolean(i.category?.trim())) : (i.status === 'done' || (i.status !== 'error' && i.status !== 'processing' && i.status !== 'compressing' && Boolean(i.title?.trim()) && Boolean(i.keywords?.trim()) && Boolean(i.category?.trim()))))
                            : filter === 'ongoing' 
                            ? items.filter(i => i.status === 'processing' || i.status === 'compressing') 
                            : items
                        } 
                        itemRefs={itemRefs}
                        onRemove={removeItem}
                        onUpdate={updateItem}
                        onRegenerate={handleRegenerate}
                        onCopy={handleCopy}
                        forceTransparency={config.forceTransparency || false}
                        onlyCategory={config.onlyCategory}
                      />
                    </div>
                  </div>
                )}
        </div>

        <div className="text-center py-4 text-xs text-slate-500 border-t border-white/5 bg-slate-950/50 backdrop-blur-md shrink-0">
           All rights reserved. Developed and maintained by Shahin Alam Emon.
        </div>
        {showExportModal && (
        <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/60 backdrop-blur-sm animate-in fade-in">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl p-8 max-w-md w-full shadow-2xl animate-in zoom-in-95 relative mx-4">
            <div className="text-emerald-400 mb-4 flex justify-center">
               <svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>
            </div>
            <h3 className="text-2xl font-bold text-center text-white mb-2">Export Complete</h3>
            <div className="flex flex-col gap-3 mb-6 bg-slate-950/50 p-4 rounded-xl border border-white/5">
              <div className="flex justify-between items-center text-sm">
                <span className="text-slate-400">Total Images:</span>
                <span className="text-white font-bold">{exportStats.count}</span>
              </div>
              <div className="flex justify-between items-center text-sm">
                <span className="text-slate-400">Total API Requests:</span>
                <span className="text-emerald-400 font-bold">{exportStats.requestCount}</span>
              </div>
              <div className="flex justify-between items-center text-sm">
                <span className="text-slate-400">Total Elapsed Time:</span>
                <span className="text-purple-400 font-bold">{exportStats.elapsedTime || 'N/A'}</span>
              </div>
              <div className="flex justify-between items-center text-sm">
                <span className="text-slate-400">File Downloaded:</span>
                <span className="text-slate-200">{exportStats.path}</span>
              </div>
              <div className="mt-4 flex justify-center">
                <button 
                  onClick={() => {
                    showNotification('File Download Location', 'Check your Downloads folder for the CSV file. Depending on your browser, it has been saved to your default download location.', 'info');
                  }}
                  className="px-4 py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-600 rounded-lg text-xs font-semibold text-slate-300 transition-colors flex items-center gap-2"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  Where is my file?
                </button>
              </div>
            </div>
            <div className="flex justify-center">
              <button onClick={() => setShowExportModal(false)} className="px-8 py-2.5 bg-slate-800 hover:bg-slate-700 text-white rounded-xl transition-all font-bold shadow-lg border border-white/5 hover:scale-105 active:scale-95">Close</button>
            </div>
          </div>
        </div>
      )}

        <div className="absolute bottom-12 right-8 z-50 animate-in slide-in-from-bottom-5 fade-in pointer-events-none">
            <div className="glass-panel px-6 py-4 rounded-2xl flex items-center gap-4 shadow-[0_0_40px_rgba(0,0,0,0.5)] border border-white/10 bg-slate-900/90 backdrop-blur-xl">
                {isProcessing ? (
                   <div className="relative w-6 h-6 flex items-center justify-center">
                     <svg className="w-5 h-5 text-emerald-400 animate-bounce drop-shadow-[0_0_8px_rgba(52,211,153,0.8)]" viewBox="0 0 24 24" fill="currentColor">
                       <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>
                     </svg>
                   </div>
                ) : (
                   <div className="w-3 h-3 rounded-full bg-slate-500"></div>
                )}
                <span className="text-base font-medium text-slate-100 font-mono tracking-tight shadow-black drop-shadow-sm">{statusMsg}</span>
            </div>
        </div>
      </main>

      {/* Global Toast Notifications Container */}
      <div className="fixed bottom-4 right-4 z-[9999] flex flex-col gap-2 pointer-events-none max-w-sm w-full sm:w-auto">
        <AnimatePresence>
          {toasts.map(toast => {
            const isSuccess = toast.type === 'success';
            const isError = toast.type === 'error';
            const isWarning = toast.type === 'warning';
            const isInfo = !toast.type || toast.type === 'info';

            return (
              <motion.div 
                key={toast.id} 
                initial={{ opacity: 0, y: 20, scale: 0.95 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 10, scale: 0.95 }}
                transition={{ duration: 0.2 }}
                className={`pointer-events-auto shadow-2xl rounded-2xl p-4 min-w-[300px] flex items-start gap-3 border backdrop-blur-xl ${
                  isSuccess 
                    ? 'bg-slate-900/95 border-emerald-500/30 text-slate-100 shadow-emerald-950/30' 
                    : isError 
                    ? 'bg-slate-900/95 border-red-500/30 text-slate-100 shadow-red-950/30' 
                    : isWarning 
                    ? 'bg-slate-900/95 border-amber-500/30 text-slate-100 shadow-amber-950/30' 
                    : 'bg-slate-900/95 border-blue-500/30 text-slate-100 shadow-blue-950/30'
                }`}
              >
                <div className={`mt-0.5 shrink-0 ${
                  isSuccess 
                    ? 'text-emerald-400' 
                    : isError 
                    ? 'text-red-400' 
                    : isWarning 
                    ? 'text-amber-400' 
                    : 'text-blue-400'
                }`}>
                  {isSuccess && <CheckCircle2 className="w-5 h-5" />}
                  {isError && <AlertCircle className="w-5 h-5" />}
                  {isWarning && <AlertTriangle className="w-5 h-5" />}
                  {isInfo && <Info className="w-5 h-5" />}
                </div>
                <div className="flex-1 min-w-0">
                  <h4 className="text-sm font-bold text-white truncate">{toast.title}</h4>
                  <p className="text-xs text-slate-300 mt-0.5 leading-relaxed break-words">{toast.message}</p>
                </div>
                <button 
                  onClick={() => setToasts(prev => prev.filter(t => t.id !== toast.id))}
                  className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-white/10 transition-colors shrink-0"
                  title="Dismiss"
                >
                  <X className="w-4 h-4" />
                </button>
              </motion.div>
            );
          })}
        </AnimatePresence>
      </div>

      {showStats && (
        <StatisticsModal
          logs={logs}
          modelStats={perfModelStats}
          models={MODELS}
          localKeys={enrichedLocalKeys}
          centralKeys={enrichedCentralKeys}
          onClose={() => setShowStats(false)}
        />
      )}

    </motion.div>
  </>
  );
}
