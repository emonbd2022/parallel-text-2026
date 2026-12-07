import { motion } from 'motion/react';
import React, { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import { where, getDocs, getDoc, updateDoc, doc, query, orderBy, limit, startAfter, setDoc, collection, deleteDoc, writeBatch, getAggregateFromServer, sum } from 'firebase/firestore';
import { db, auth } from '../lib/firebase';
import { useAuth, UserData, AppNotification, ADMIN_EMAILS } from '../contexts/AuthContext';
import { Shield, Search, RefreshCw, Trash2, CheckCircle2, AlertTriangle, Loader2, Send, Bell, X, Info, CheckCircle, Users, Globe, UserPlus, Eye, MessageSquare, ArrowUpDown, Image as ImageIcon, Key, Sparkles, Plus, Copy, Check, Zap, User, Download, Upload, Laptop, Smartphone, ShieldCheck, Flame, Power, CheckSquare, Square, SlidersHorizontal, CreditCard, Clock, RotateCcw, Trophy, Activity } from 'lucide-react';
import { 
  fetchAdminCentralKeys, 
  addCentralKeyToFirestore, 
  toggleCentralKeyStatus,
  toggleBatchCentralKeysStatus,
  deleteCentralKeyFromFirestore,
  deleteAllCentralKeys,
  deduplicateCentralKeysOnServer,
  parseCentralKeysCSV,
  importCentralKeys,
  resetAdminCentralKeyStats,
  CentralKeyRecord 
} from '../services/centralKeyService';
import { DeadApiModal } from '../components/DeadApiModal';
import { recordFirestoreRead, recordFirestoreWrite, isFirestoreQuotaExhausted, handleFirestoreError } from '../utils/firestoreAudit';
import { 
  getAllPayments, 
  approveSubscriptionPayment, 
  rejectSubscriptionPayment, 
  SUBSCRIPTION_PRICE_BDT 
} from '../services/paymentService';
import { PaymentRecord } from '../types';
import { formatExpiryDate, isPlanLifetime, isUserPlanExpired, isUserUnlimitedActive } from '../utils/planUtils';

type SortOption = 'recent_active' | 'recently_signed_up' | 'top_users' | 'least_active' | 'plan_active' | 'plan_expired' | 'plan_ending_soon';

export const AdminDashboard: React.FC = () => {
  const { userData: currentAdmin, maintenanceMode, setMaintenanceMode, centralModeEnabled, setCentralModeEnabled, notifications, setNotifications, deleteNotification } = useAuth();
  
  // Dashboard Tabs: 'users' | 'notifications' | 'keys' | 'payments'
  const [activeTab, setActiveTab] = useState<'users' | 'notifications' | 'keys' | 'payments'>('users');
  const [sortBy, setSortBy] = useState<SortOption>('recent_active');
  const [planFilter, setPlanFilter] = useState<'all' | 'active' | 'expired' | 'free'>('all');
  const [viewMode, setViewMode] = useState<'paginated' | 'all'>('paginated');

  // Cache pages in sessionStorage so navigating away and returning costs 0 Firestore reads
  const getInitialUsersCache = (): Record<number, UserData[]> => {
    try {
      const s = sessionStorage.getItem('adminCachedUsersByPage');
      return s ? JSON.parse(s) : {};
    } catch {
      return {};
    }
  };

  // Cache All Users dataset in sessionStorage so repeat viewings in current session cost 0 reads
  const getInitialAllUsersCache = (): UserData[] => {
    try {
      const s = sessionStorage.getItem('adminCachedAllUsers');
      return s ? JSON.parse(s) : [];
    } catch {
      return [];
    }
  };

  const [currentPage, setCurrentPage] = useState(1);
  const [searchTerm, setSearchTerm] = useState("");
  const [usersByPage, setUsersByPage] = useState<Record<number, UserData[]>>(getInitialUsersCache);
  const [allUsers, setAllUsers] = useState<UserData[]>(getInitialAllUsersCache);
  const [lastVisibleByPage, setLastVisibleByPage] = useState<Record<number, any>>({});
  const [loading, setLoading] = useState(false);
  const [isFetchingAllUsers, setIsFetchingAllUsers] = useState(false);
  const [allUsersModalOpen, setAllUsersModalOpen] = useState(false);
  const [allUsersError, setAllUsersError] = useState<string | null>(null);
  const [totalProcessedImagesGlobal, setTotalProcessedImagesGlobal] = useState<number | null>(null);
  const [isCalculatingTotal, setIsCalculatingTotal] = useState(false);
  
  // User Deletion State
  const [userToDelete, setUserToDelete] = useState<UserData | null>(null);
  const [isDeletingUser, setIsDeletingUser] = useState(false);

  // User Plan Reset State
  const [userToResetPlan, setUserToResetPlan] = useState<UserData | null>(null);
  const [isResettingPlan, setIsResettingPlan] = useState(false);
  
  // Clean Data Modal & Execution State
  const [globalNotifModalOpen, setGlobalNotifModalOpen] = useState(false);
  const [globalNotifTitle, setGlobalNotifTitle] = useState('');
  const [globalNotifMessage, setGlobalNotifMessage] = useState('');
  const [globalNotifType, setGlobalNotifType] = useState('info');
  const [sendingNotif, setSendingNotif] = useState(false);
  const [cleanModalOpen, setCleanModalOpen] = useState(false);
  const [cleanProgress, setCleanProgress] = useState<{ total: number; current: number; status: 'idle' | 'running' | 'done' | 'error'; message: string }>({
    total: 0,
    current: 0,
    status: 'idle',
    message: ''
  });

  // Server Notification Management State (Independent from user's personal unread bell notifications)
  const [serverNotifications, setServerNotifications] = useState<AppNotification[]>(() => {
    try {
      const s = sessionStorage.getItem('adminCachedServerNotifs');
      return s ? JSON.parse(s) : [];
    } catch {
      return [];
    }
  });
  const [loadingNotifs, setLoadingNotifs] = useState(false);
  const [notifFilter, setNotifFilter] = useState<'all' | 'global' | 'signups' | 'payments'>('all');
  const [deletingNotifId, setDeletingNotifId] = useState<string | null>(null);
  const [viewingAdminNotif, setViewingAdminNotif] = useState<AppNotification | null>(null);

  // Payments & Subscription Management State
  const [payments, setPayments] = useState<PaymentRecord[]>([]);
  const [loadingPayments, setLoadingPayments] = useState(false);
  const [paymentFilter, setPaymentFilter] = useState<'all' | 'pending' | 'approved' | 'rejected'>('all');
  const [paymentSearch, setPaymentSearch] = useState('');
  const [approvingPaymentId, setApprovingPaymentId] = useState<string | null>(null);
  const [rejectingPaymentId, setRejectingPaymentId] = useState<string | null>(null);
  const [copiedPaymentTrx, setCopiedPaymentTrx] = useState<string | null>(null);

  const fetchPayments = async () => {
    setLoadingPayments(true);
    try {
      const list = await getAllPayments();
      setPayments(list);
    } catch (e) {
      console.error("Error fetching payments:", e);
    } finally {
      setLoadingPayments(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'payments') {
      fetchPayments();
    }
  }, [activeTab]);

  const handleAdminApprovePayment = async (pay: { id: string; userId?: string; userEmail?: string; userName?: string; trxId?: string; amount?: number; method?: 'bkash' | 'nagad' }) => {
    if (!currentAdmin?.email) return;
    setApprovingPaymentId(pay.id);
    try {
      await approveSubscriptionPayment({
        paymentId: pay.id,
        userId: pay.userId,
        userEmail: pay.userEmail,
        userName: pay.userName,
        trxId: pay.trxId,
        amount: pay.amount || SUBSCRIPTION_PRICE_BDT,
        method: pay.method || 'bkash',
        adminEmail: currentAdmin.email
      });
      setPayments(prev => prev.map(p => p.id === pay.id ? { ...p, status: 'approved', approvedAt: new Date().toISOString() } : p));
      if (viewingAdminNotif && (viewingAdminNotif.paymentId === pay.id || viewingAdminNotif.id === `notif_${pay.id}`)) {
        setViewingAdminNotif(null);
      }
      fetchServerNotifications(true);
      alert('পেমেন্ট সফলভাবে অনুমোদিত হয়েছে! ব্যবহারকারীর ১ মাসের Unlimited সাবস্ক্রিপশন সক্রিয় হয়েছে।');
    } catch (e: any) {
      alert(e?.message || 'Failed to approve payment');
    } finally {
      setApprovingPaymentId(null);
    }
  };

  const handleAdminRejectPayment = async (pay: { id: string; userId?: string; userEmail?: string; userName?: string; trxId?: string }) => {
    if (!currentAdmin?.email) return;
    const reason = prompt('বাতিল করার কারণ লিখুন (Rejection Reason):', 'TrxID could not be verified / Payment not received');
    if (reason === null) return;
    setRejectingPaymentId(pay.id);
    try {
      await rejectSubscriptionPayment({
        paymentId: pay.id,
        userId: pay.userId,
        userEmail: pay.userEmail,
        userName: pay.userName,
        trxId: pay.trxId,
        reason,
        adminEmail: currentAdmin.email
      });
      setPayments(prev => prev.map(p => p.id === pay.id ? { ...p, status: 'rejected', rejectionReason: reason } : p));
      if (viewingAdminNotif && (viewingAdminNotif.paymentId === pay.id || viewingAdminNotif.id === `notif_${pay.id}`)) {
        setViewingAdminNotif(null);
      }
      fetchServerNotifications(true);
    } catch (e: any) {
      alert(e?.message || 'Failed to reject payment');
    } finally {
      setRejectingPaymentId(null);
    }
  };

  // API Keys state
  const [centralKeys, setCentralKeys] = useState<CentralKeyRecord[]>([]);
  const [loadingKeys, setLoadingKeys] = useState(false);
  const [showAddKeyForm, setShowAddKeyForm] = useState(false);
  const [showDeadApiModal, setShowDeadApiModal] = useState(false);
  const [newKeyLabel, setNewKeyLabel] = useState('');
  const [newKeyValue, setNewKeyValue] = useState('');
  const [isAddingKey, setIsAddingKey] = useState(false);
  const [addKeyError, setAddKeyError] = useState<string | null>(null);
  const [copiedKeyId, setCopiedKeyId] = useState<string | null>(null);
  const [keySearchTerm, setKeySearchTerm] = useState('');
  const [togglingKeyId, setTogglingKeyId] = useState<string | null>(null);
  const [selectedKeyIds, setSelectedKeyIds] = useState<string[]>([]);
  const [keyStatusFilter, setKeyStatusFilter] = useState<'all' | 'active' | 'disabled' | 'dead'>('all');
  const [keySortBestFirst, setKeySortBestFirst] = useState<boolean>(true);
  const [showAllTopKeys, setShowAllTopKeys] = useState<boolean>(false);
  const [isResettingKeyStats, setIsResettingKeyStats] = useState<boolean>(false);

  const handleResetCentralKeyStats = async () => {
    if (!window.confirm('Reset performance scores and latency counters for all Central API keys?')) return;
    setIsResettingKeyStats(true);
    try {
      await resetAdminCentralKeyStats();
      await fetchCentralKeys(true);
    } catch (e: any) {
      alert('Failed to reset key stats: ' + (e?.message || e));
    } finally {
      setIsResettingKeyStats(false);
    }
  };

  const bestCentralKeys = useMemo(() => {
    return centralKeys
      .filter(k => k.enabled && !k.isDead && k.status !== 'dead')
      .slice()
      .sort((a, b) => {
        const aScore = a.stats?.score ?? 70;
        const bScore = b.stats?.score ?? 70;
        if (bScore !== aScore) return bScore - aScore;
        const aSucc = a.stats?.successCount ?? 0;
        const bSucc = b.stats?.successCount ?? 0;
        if (bSucc !== aSucc) return bSucc - aSucc;
        const aLat = (a.stats?.avgLatencyMs && a.stats.avgLatencyMs > 0) ? a.stats.avgLatencyMs : 999999;
        const bLat = (b.stats?.avgLatencyMs && b.stats.avgLatencyMs > 0) ? b.stats.avgLatencyMs : 999999;
        return aLat - bLat;
      });
  }, [centralKeys]);

  const fetchCentralKeys = async (forceRefresh = false) => {
    setLoadingKeys(true);
    try {
      const data = await fetchAdminCentralKeys(forceRefresh);
      if (Array.isArray(data)) {
        setCentralKeys(data);
      }
    } catch (e) {
      console.log('[Admin Dashboard] Notice fetching central keys:', e);
    }
    setLoadingKeys(false);
  };

  useEffect(() => {
    if (activeTab === 'keys') {
      fetchCentralKeys(false);
    }
  }, [activeTab]);

  const handleAddCentralKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newKeyValue.trim()) {
      setAddKeyError('API key string is required');
      return;
    }
    setIsAddingKey(true);
    setAddKeyError(null);
    try {
      const adminName = currentAdmin?.name || currentAdmin?.nickname || (currentAdmin?.email ? currentAdmin.email.split('@')[0] : 'Admin');
      await addCentralKeyToFirestore(
        newKeyLabel.trim() || `Central Key ${centralKeys.length + 1}`,
        newKeyValue.trim(),
        currentAdmin?.uid,
        currentAdmin?.email,
        adminName
      );
      setNewKeyLabel('');
      setNewKeyValue('');
      setShowAddKeyForm(false);
      await fetchCentralKeys();
    } catch (err: any) {
      setAddKeyError(err.message || 'Failed to add API key');
    } finally {
      setIsAddingKey(false);
    }
  };

  const copyKeyIdentifier = (id: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKeyId(id);
    setTimeout(() => setCopiedKeyId(null), 2000);
  };

  const toggleKeyStatus = async (id: string, currentEnabled: boolean, currentStatus?: string) => {
    try {
      setTogglingKeyId(id);
      const nextEnabled = !currentEnabled;
      const nextStatus = nextEnabled ? 'active' : 'disabled';
      
      // Optimistic update in UI
      setCentralKeys(prev => prev.map(k => k.id === id ? { 
        ...k, 
        enabled: nextEnabled,
        status: nextStatus,
        isDead: nextEnabled ? false : k.isDead,
        deadReason: nextEnabled ? '' : k.deadReason
      } : k));

      await toggleCentralKeyStatus(id, nextEnabled, { 
        status: nextStatus, 
        isDead: false, 
        deadReason: '' 
      });
      await fetchCentralKeys(true);
    } catch (e) {
      console.error("Failed to toggle central key status:", e);
    } finally {
      setTogglingKeyId(null);
    }
  };

  const handleBatchToggleStatus = async (enable: boolean, specificIds?: string[]) => {
    const idsToUpdate = specificIds || (selectedKeyIds.length > 0 ? selectedKeyIds : centralKeys.map(k => k.id));
    if (idsToUpdate.length === 0) return;

    const actionName = enable ? 'ENABLE' : 'DISABLE';
    const confirmMsg = specificIds || selectedKeyIds.length > 0
      ? `Are you sure you want to ${actionName} ${idsToUpdate.length} selected Central API key(s)?`
      : `Are you sure you want to ${actionName} ALL ${idsToUpdate.length} Central API keys?`;
    if (!window.confirm(confirmMsg)) return;

    try {
      setLoadingKeys(true);
      const idSet = new Set(idsToUpdate);
      setCentralKeys(prev => prev.map(k => idSet.has(k.id) ? {
        ...k,
        enabled: enable,
        status: enable ? 'active' : (k.status === 'dead' ? 'dead' : 'disabled'),
        isDead: enable ? false : k.isDead,
        deadReason: enable ? '' : k.deadReason
      } : k));

      await toggleBatchCentralKeysStatus(idsToUpdate, enable);
      await fetchCentralKeys(true);
      setSelectedKeyIds([]);
    } catch (e: any) {
      alert(`Failed to ${actionName.toLowerCase()} keys: ` + (e?.message || e));
    } finally {
      setLoadingKeys(false);
    }
  };

  const [isDeduplicating, setIsDeduplicating] = useState(false);
  const [dedupResult, setDedupResult] = useState<string | null>(null);

  const toggleCentralMode = async () => {
      const newMode = !centralModeEnabled;
      setCentralModeEnabled(newMode);
      if (!isFirestoreQuotaExhausted()) {
        try {
            await setDoc(doc(db, 'settings', 'general'), { centralModeEnabled: newMode }, { merge: true });
            recordFirestoreWrite('settings', 1, 'AdminDashboard:toggleCentralMode');
        } catch(e) {
            handleFirestoreError(e, 'AdminDashboard:toggleCentralMode');
        }
      }
  };

  const handleDeduplicate = async () => {
    setIsDeduplicating(true);
    setDedupResult(null);
    try {
      const res = await deduplicateCentralKeysOnServer();
      if (res.success) {
        setDedupResult(res.removedCount > 0 
          ? `Deduplication complete: Removed ${res.removedCount} duplicate key(s). Remaining: ${res.deduplicatedCount}.`
          : `All keys are already unique (${res.deduplicatedCount} total).`
        );
        await fetchCentralKeys(true);
      }
    } catch (e: any) {
      setDedupResult(`Deduplication notice: ${e?.message || e}`);
    } finally {
      setIsDeduplicating(false);
      setTimeout(() => setDedupResult(null), 6000);
    }
  };

  const [isImportingCSV, setIsImportingCSV] = useState(false);
  const [importResult, setImportResult] = useState<string | null>(null);
  const csvFileInputRef = useRef<HTMLInputElement | null>(null);

  const handleImportCSVFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsImportingCSV(true);
    setImportResult(null);

    try {
      const text = await file.text();
      const parsedKeys = parseCentralKeysCSV(text);

      if (parsedKeys.length === 0) {
        setImportResult("No valid API keys found in CSV. Please verify the CSV format: api label,api key,contributor name,contributor gmail,added on,status");
        return;
      }

      const res = await importCentralKeys(parsedKeys);
      if (res.success) {
        const msg = `Successfully imported/updated ${res.addedCount} key(s).${res.skippedCount > 0 ? ` (${res.skippedCount} invalid skipped)` : ''} Total central keys: ${res.totalKeys}.`;
        setImportResult(msg);
        await fetchCentralKeys(true);
      } else {
        setImportResult(`Import failed: ${res.error || 'Unknown error'}`);
      }
    } catch (err: any) {
      console.error("CSV import error:", err);
      setImportResult(`Error parsing or importing CSV: ${err?.message || err}`);
    } finally {
      setIsImportingCSV(false);
      if (csvFileInputRef.current) {
        csvFileInputRef.current.value = '';
      }
      setTimeout(() => setImportResult(null), 8000);
    }
  };

  const handleExportCSV = async () => {
    try {
      let idToken = '';
      if (auth.currentUser) idToken = await auth.currentUser.getIdToken(true);
      const res = await fetch('/api/admin/keys/export-csv', {
        headers: { 'Authorization': `Bearer ${idToken}` }
      });
      if (!res.ok) throw new Error("Failed to export CSV");
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'central_api_keys.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      alert("Error exporting CSV: " + e);
    }
  };

  const [isClearingAll, setIsClearingAll] = useState(false);
  const handleClearAll = async () => {
    if (!window.confirm("CRITICAL WARNING: Are you sure you want to PERMANENTLY DELETE ALL Central API keys from the authoritative server registry and Firestore database? This cannot be undone and will clear all central keys for all users!")) return;
    setIsClearingAll(true);
    try {
      const res = await deleteAllCentralKeys();
      if (res.success) {
        setCentralKeys([]);
        setSelectedKeyIds([]);
        setRevealedKeys({});
        setImportResult("All Central API keys have been permanently deleted from server and database.");
        setTimeout(() => setImportResult(null), 6000);
      } else {
        throw new Error(res.error || "Failed to clear central keys");
      }
    } catch (e: any) {
      alert("Error clearing central keys: " + (e?.message || e));
    } finally {
      setIsClearingAll(false);
      await fetchCentralKeys(true);
    }
  };

  const [revealedKeys, setRevealedKeys] = useState<Record<string, string>>({});
  const handleReveal = async () => {
    if (!window.confirm("Are you sure you want to reveal decrypted API keys? These are sensitive credentials.")) return;
    try {
      let idToken = '';
      if (auth.currentUser) idToken = await auth.currentUser.getIdToken(true);
      const res = await fetch('/api/admin/keys/reveal', {
        headers: { 'Authorization': `Bearer ${idToken}` }
      });
      const data = await res.json();
      if (data.success && Array.isArray(data.keys)) {
        const keyMap: Record<string, string> = {};
        data.keys.forEach((k: any) => { keyMap[k.id] = k.decryptedKey; });
        setRevealedKeys(keyMap);
        setTimeout(() => setRevealedKeys({}), 30000); // Hide after 30s
      } else {
        throw new Error("Reveal request failed");
      }
    } catch (e) {
      alert("Error revealing keys: " + e);
    }
  };

  const deleteKey = async (id: string) => {
    if (!window.confirm("Are you sure you want to delete this Central API key from Firestore database?")) return;
    try {
      await deleteCentralKeyFromFirestore(id);
      setCentralKeys(prev => prev.filter(k => k.id !== id));
    } catch (e) {
      console.error(e);
    }
  };

  // Fetch all active notifications directly from server for the Admin Notification Center
  const lastFetchedNotifsTimeRef = useRef<number>(0);
  const fetchServerNotifications = async (force = false) => {
    if (!db) return;
    const now = Date.now();
    if (!force && (now - lastFetchedNotifsTimeRef.current < 60000) && serverNotifications.length > 0) {
      return;
    }
    setLoadingNotifs(true);
    try {
      const q = query(collection(db, 'notifications'), orderBy('createdAt', 'desc'), limit(50));
      const snap = await getDocs(q);
      recordFirestoreRead('notifications', snap.docs.length || 1, 'AdminDashboard:fetchServerNotifications');
      const list: AppNotification[] = [];
      snap.forEach(d => list.push(d.data() as AppNotification));
      setServerNotifications(list);
      lastFetchedNotifsTimeRef.current = Date.now();
      try {
        sessionStorage.setItem('adminCachedServerNotifs', JSON.stringify(list));
      } catch {}
    } catch (e) {
      console.error("Error fetching notifications from server:", e);
    } finally {
      setLoadingNotifs(false);
    }
  };

  // Auto-fetch server notifications when switching to the notifications tab
  useEffect(() => {
    if (activeTab === 'notifications') {
      fetchServerNotifications();
    }
  }, [activeTab]);

  // Delete notification from server (Admin action only)
  const handleDeleteServerNotif = async (id: string) => {
    if (!id) return;
    setDeletingNotifId(id);
    try {
      await deleteNotification(id, true);
      setServerNotifications(prev => {
        const updated = prev.filter(n => n.id !== id);
        try { sessionStorage.setItem('adminCachedServerNotifs', JSON.stringify(updated)); } catch {}
        return updated;
      });
      if (viewingAdminNotif?.id === id) {
        setViewingAdminNotif(null);
      }
    } catch (e) {
      console.error("Failed to delete notification from server:", e);
      alert("Failed to delete notification from server.");
    } finally {
      setDeletingNotifId(null);
    }
  };

  // Guard against duplicate in-flight requests and StrictMode double-mount executions
  const isFetchingRef = useRef(false);
  const initialFetchAttemptedRef = useRef(false);
  const isFetchingAllUsersRef = useRef(false);

  // Sync usersByPage to sessionStorage for 0-cost repeat viewings across routes
  useEffect(() => {
    try {
      if (Object.keys(usersByPage).length > 0) {
        sessionStorage.setItem('adminCachedUsersByPage', JSON.stringify(usersByPage));
      }
    } catch {}
  }, [usersByPage]);

  // Sync allUsers to sessionStorage
  useEffect(() => {
    try {
      if (allUsers.length > 0) {
        sessionStorage.setItem('adminCachedAllUsers', JSON.stringify(allUsers));
      }
    } catch {}
  }, [allUsers]);

  const handleSendGlobalNotification = async () => {
    if (!globalNotifMessage.trim()) return;
    setSendingNotif(true);
    try {
      const notifId = 'global_' + Date.now() + '_' + Math.random().toString(36).substring(2,9);
      const newNotif: AppNotification = {
        id: notifId,
        targetUid: 'all',
        type: globalNotifType,
        userName: globalNotifTitle || 'Global Notice',
        message: globalNotifMessage,
        createdAt: new Date().toISOString(),
        read: false
      };
      if (!isFirestoreQuotaExhausted()) {
        await setDoc(doc(db, 'notifications', notifId), newNotif);
        recordFirestoreWrite('notifications', 1, 'AdminDashboard:sendGlobalNotification');
      }
      setServerNotifications(prev => {
        const updated = [newNotif, ...prev.filter(n => n.id !== notifId)];
        try { sessionStorage.setItem('adminCachedServerNotifs', JSON.stringify(updated)); } catch {}
        return updated;
      });
      setGlobalNotifModalOpen(false);
      setGlobalNotifTitle('');
      setGlobalNotifMessage('');
    } catch (e) {
      handleFirestoreError(e, 'AdminDashboard:sendGlobalNotification');
      alert("Note: Notification recorded locally (Firestore writes are temporarily paused due to free-tier daily quota).");
    } finally {
      setSendingNotif(false);
    }
  };

  const toggleMaintenance = async () => {
    const newMode = !maintenanceMode;
    setMaintenanceMode(newMode);
    try {
      localStorage.setItem('maintenanceMode', String(newMode));
    } catch {}
    if (!isFirestoreQuotaExhausted()) {
      try {
        await setDoc(doc(db, 'settings', 'general'), { maintenanceMode: newMode }, { merge: true });
        recordFirestoreWrite('settings', 1, 'AdminDashboard:toggleMaintenance');
      } catch (e) {
        handleFirestoreError(e, 'AdminDashboard:toggleMaintenance');
      }
    }
  };

  const fetchPage = useCallback(async (page: number, forceRefresh = false) => {
    // Zero-read guarantee: If cached in state and not forcing refresh, do NOT touch Firestore
    if (!forceRefresh && usersByPage[page] && usersByPage[page].length > 0) {
      return;
    }

    if (isFetchingRef.current) return;
    isFetchingRef.current = true;

    try {
      setLoading(true);
      let q = query(
        collection(db, 'users'), 
        orderBy('totalProcessedImages', 'desc'),
        limit(5)
      );
      
      if (page > 1) {
        const cursor = lastVisibleByPage[page - 1];
        if (!cursor) {
           isFetchingRef.current = false;
           setLoading(false);
           return;
        }
        q = query(
          collection(db, 'users'),
          orderBy('totalProcessedImages', 'desc'),
          startAfter(cursor),
          limit(5)
        );
      }

      const querySnapshot = await getDocs(q);
      recordFirestoreRead('users', querySnapshot.docs.length || 1, 'AdminDashboard:fetchPage');
      const usersData: UserData[] = [];
      querySnapshot.forEach((d) => {
        const u = d.data() as UserData;
        usersData.push(u);
      });

      if (querySnapshot.docs.length > 0) {
        setLastVisibleByPage(prev => ({ ...prev, [page]: querySnapshot.docs[querySnapshot.docs.length - 1] }));
      }
      
      setUsersByPage(prev => ({ ...prev, [page]: usersData }));
    } catch (error) {
      console.error("Error fetching users:", error);
    } finally {
      setLoading(false);
      isFetchingRef.current = false;
    }
  }, [lastVisibleByPage, usersByPage]);

  // Explicit All Users Fetcher — ONLY executed upon explicit admin confirmation
  const fetchAllUsers = async () => {
    if (isFetchingAllUsersRef.current) return;
    isFetchingAllUsersRef.current = true;
    setIsFetchingAllUsers(true);
    setAllUsersError(null);

    try {
      const q = query(collection(db, 'users'), orderBy('totalProcessedImages', 'desc'));
      const snapshot = await getDocs(q);
      recordFirestoreRead('users', snapshot.docs.length || 1, 'AdminDashboard:fetchAllUsers');
      const list: UserData[] = [];
      snapshot.forEach(docSnap => {
        const d = docSnap.data();
        // Strict allowlist mapping to avoid pulling any unneeded fields
        list.push({
          uid: d.uid || docSnap.id,
          name: d.name || 'User',
          email: d.email || '',
          photoURL: d.photoURL || '',
          nickname: d.nickname || '',
          credits: typeof d.credits === 'number' ? d.credits : 0,
          unlimited: Boolean(d.unlimited),
          totalProcessedImages: typeof d.totalProcessedImages === 'number' ? d.totalProcessedImages : 0,
          plan: d.plan || (d.unlimited ? 'unlimited' : 'free'),
          planStartDate: d.planStartDate || '',
          planEndDate: d.planEndDate || '',
          blocked: Boolean(d.blocked),
          role: d.role || 'user',
          joinDate: d.joinDate || d.createdAt || '',
          createdAt: d.createdAt || d.joinDate || '',
          lastActiveAt: d.lastActiveAt || d.lastLoginAt || d.lastSeen || '',
          deviceIds: d.deviceIds || [],
          devices: d.devices || [],
          centralApiAccess: Boolean(d.centralApiAccess),
          deviceLimitReached: Boolean(d.deviceLimitReached)
        } as UserData);
      });

      setAllUsers(list);
      setViewMode('all');
      setAllUsersModalOpen(false);
      try {
        sessionStorage.setItem('adminCachedAllUsers', JSON.stringify(list));
      } catch (e) {
        console.warn("Could not cache all users to sessionStorage:", e);
      }
    } catch (err: any) {
      console.error("Failed to load all users:", err);
      setAllUsersError(err?.message || "Failed to load all users from database.");
    } finally {
      setIsFetchingAllUsers(false);
      isFetchingAllUsersRef.current = false;
    }
  };

  useEffect(() => {
    // Fetch only if page 1 has no cached data and hasn't been fetched yet
    if (currentPage === 1 && !initialFetchAttemptedRef.current) {
      initialFetchAttemptedRef.current = true;
      if (!usersByPage[1] || usersByPage[1].length === 0) {
        fetchPage(1);
      }
    } else if (currentPage > 1) {
      if (!usersByPage[currentPage] || usersByPage[currentPage].length === 0) {
        fetchPage(currentPage);
      }
    }
  }, [currentPage, fetchPage, usersByPage]);

  // Search executes on explicit user action (button click or Enter key)
  const handleSearch = async () => {
    const term = searchTerm.trim().toLowerCase();
    if (!term) {
      if (viewMode === 'paginated') {
        fetchPage(1, true);
      }
      return;
    }
    setLoading(true);
    try {
      let candidateUsers = allUsers;
      if (!candidateUsers || candidateUsers.length === 0) {
        const snap = await getDocs(collection(db, 'users'));
        recordFirestoreRead('users', snap.docs.length || 1, 'AdminDashboard:searchUsers');
        const list: UserData[] = [];
        snap.forEach(docSnap => {
          const d = docSnap.data();
          list.push({
            uid: d.uid || docSnap.id,
            name: d.name || 'User',
            email: d.email || '',
            photoURL: d.photoURL || '',
            nickname: d.nickname || '',
            credits: typeof d.credits === 'number' ? d.credits : 0,
            unlimited: Boolean(d.unlimited),
            totalProcessedImages: typeof d.totalProcessedImages === 'number' ? d.totalProcessedImages : 0,
            plan: d.plan || (d.unlimited ? 'unlimited' : 'free'),
            planStartDate: d.planStartDate || '',
            planEndDate: d.planEndDate || '',
            blocked: Boolean(d.blocked),
            role: d.role || 'user',
            joinDate: d.joinDate || d.createdAt || '',
            createdAt: d.createdAt || d.joinDate || '',
            lastActiveAt: d.lastActiveAt || d.lastLoginAt || d.lastSeen || '',
            deviceIds: d.deviceIds || [],
            devices: d.devices || [],
            centralApiAccess: Boolean(d.centralApiAccess),
            deviceLimitReached: Boolean(d.deviceLimitReached)
          } as UserData);
        });
        candidateUsers = list;
        setAllUsers(list);
        try {
          sessionStorage.setItem('adminCachedAllUsers', JSON.stringify(list));
        } catch {}
      }

      const res = candidateUsers.filter(u => 
        (u.email && u.email.toLowerCase().includes(term)) ||
        (u.name && u.name.toLowerCase().includes(term)) ||
        (u.nickname && u.nickname.toLowerCase().includes(term)) ||
        (u.uid && u.uid.toLowerCase().includes(term)) ||
        (u.plan && u.plan.toLowerCase().includes(term))
      );

      if (viewMode === 'all') {
        // In all mode, filteredUsers will automatically reflect this
      } else {
        setUsersByPage({ 1: res });
        setCurrentPage(1);
      }
    } catch (e) {
      console.error("Search query error:", e);
    } finally {
      setLoading(false);
    }
  };

  const handleUpdateUser = async (uid: string, updates: Partial<UserData>) => {
    try {
      if (!isFirestoreQuotaExhausted()) {
        await updateDoc(doc(db, 'users', uid), updates);
        recordFirestoreWrite('users', 1, 'AdminDashboard:updateUser');
      }
      setUsersByPage(prev => {
        const next = { ...prev };
        for (const p of Object.keys(next)) {
           const pageNum = Number(p);
           next[pageNum] = (next[pageNum] || []).map(u => u.uid === uid ? { ...u, ...updates } : u);
        }
        return next;
      });
      setAllUsers(prev => prev.map(u => u.uid === uid ? { ...u, ...updates } : u));
    } catch (error) {
      handleFirestoreError(error, 'AdminDashboard:updateUser');
      console.error("Error updating user:", error);
    }
  };

  const handleResetUserDevices = async (targetUser: UserData) => {
    const targetName = targetUser.name || targetUser.email || 'this user';
    if (!window.confirm(`Reset device authorization slots for ${targetName}?\n\nThis will clear their 2 registered device slots in Firestore, immediately restoring login access if they reached the 2-device limit.`)) {
      return;
    }

    try {
      if (!isFirestoreQuotaExhausted()) {
        await updateDoc(doc(db, 'users', targetUser.uid), {
          deviceIds: [],
          devices: [],
          lastActiveAt: new Date().toISOString()
        });
        recordFirestoreWrite('users', 1, 'AdminDashboard:resetUserDevices');
      }

      setUsersByPage(prev => {
        const next = { ...prev };
        for (const p of Object.keys(next)) {
          const pageNum = Number(p);
          next[pageNum] = (next[pageNum] || []).map(u => u.uid === targetUser.uid ? { ...u, deviceIds: [], devices: [] } : u);
        }
        try {
          sessionStorage.setItem('adminCachedUsersByPage', JSON.stringify(next));
        } catch {}
        return next;
      });
      setAllUsers(prev => {
        const next = prev.map(u => u.uid === targetUser.uid ? { ...u, deviceIds: [], devices: [] } : u);
        try {
          sessionStorage.setItem('adminCachedAllUsers', JSON.stringify(next));
        } catch {}
        return next;
      });
      alert(`Device authorization slots successfully reset for ${targetName}. The user can now register new devices upon login.`);
    } catch (error: any) {
      handleFirestoreError(error, 'AdminDashboard:resetUserDevices');
      console.error("Error resetting devices:", error);
      alert(`Failed to reset devices: ${error?.message || 'Unknown error'}`);
    }
  };

  const confirmDeleteUser = async () => {
    if (!userToDelete || !db) return;
    setIsDeletingUser(true);
    try {
      const uid = userToDelete.uid;
      await deleteDoc(doc(db, 'users', uid));
      recordFirestoreWrite('users', 1, 'AdminDashboard:deleteUser');

      // Remove from paginated state and sessionStorage cache
      setUsersByPage(prev => {
        const next = { ...prev };
        for (const p of Object.keys(next)) {
          const pageNum = Number(p);
          next[pageNum] = (next[pageNum] || []).filter(u => u.uid !== uid);
        }
        try {
          sessionStorage.setItem('adminCachedUsersByPage', JSON.stringify(next));
        } catch {}
        return next;
      });

      // Remove from allUsers state and sessionStorage cache
      setAllUsers(prev => {
        const next = prev.filter(u => u.uid !== uid);
        try {
          sessionStorage.setItem('adminCachedAllUsers', JSON.stringify(next));
        } catch {}
        return next;
      });

      setUserToDelete(null);
    } catch (error: any) {
      console.error("Error deleting user from database:", error);
      alert(`Failed to delete user: ${error?.message || 'Unknown error'}`);
    } finally {
      setIsDeletingUser(false);
    }
  };

  const confirmResetUserPlan = async () => {
    if (!userToResetPlan || !db) return;
    setIsResettingPlan(true);
    try {
      const uid = userToResetPlan.uid;
      const targetName = userToResetPlan.name || userToResetPlan.email || 'user';
      const pastDate = new Date(Date.now() - 1000).toISOString();
      const updates = {
        credits: 0,
        unlimited: false,
        plan: 'expired',
        planEndDate: pastDate,
        subscriptionExpiresAt: pastDate,
        lastActiveAt: new Date().toISOString()
      };

      if (!isFirestoreQuotaExhausted()) {
        await updateDoc(doc(db, 'users', uid), updates);
        recordFirestoreWrite('users', 1, 'AdminDashboard:resetUserPlan');

        // Send warning notification to user doc
        const notifId = `reset_${uid}_${Date.now()}`;
        await setDoc(doc(db, 'notifications', notifId), {
          id: notifId,
          targetUid: uid,
          type: 'warning',
          message: 'আপনার সাবস্ক্রিপশন প্ল্যান রিসেট করা হয়েছে এবং ক্রেডিট শূন্য (০) করা হয়েছে। আনলিমিটেড প্রসেসিং অব্যাহত রাখতে দয়া করে প্ল্যান রিনিউ করুন (৳২০০/মাস)।',
          userName: targetName,
          userEmail: userToResetPlan.email || '',
          createdAt: new Date().toISOString(),
          read: false
        }).catch(() => {});
      }

      setUsersByPage(prev => {
        const next = { ...prev };
        for (const p of Object.keys(next)) {
          const pageNum = Number(p);
          next[pageNum] = (next[pageNum] || []).map(u => u.uid === uid ? { ...u, ...updates } as any : u);
        }
        try {
          sessionStorage.setItem('adminCachedUsersByPage', JSON.stringify(next));
        } catch {}
        return next;
      });

      setAllUsers(prev => {
        const next = prev.map(u => u.uid === uid ? { ...u, ...updates } as any : u);
        try {
          sessionStorage.setItem('adminCachedAllUsers', JSON.stringify(next));
        } catch {}
        return next;
      });

      setUserToResetPlan(null);
      alert(`Plan successfully reset to zero for ${targetName}. Their credits are set to 0 and unlimited status is revoked.`);
    } catch (error: any) {
      handleFirestoreError(error, 'AdminDashboard:resetUserPlan');
      console.error("Error resetting plan to zero:", error);
      alert(`Failed to reset plan: ${error?.message || 'Unknown error'}`);
    } finally {
      setIsResettingPlan(false);
    }
  };

  const handlePlanChange = (uid: string, newPlan: string) => {
    const start = new Date();
    const end = new Date();
    let newCredits = 0;
    let unlimited = false;
    let planEndDate: string | null = end.toISOString();

    if (newPlan === 'starter') {
       end.setMonth(end.getMonth() + 1);
       newCredits = 2000;
       planEndDate = end.toISOString();
    } else if (newPlan === 'pro') {
       end.setMonth(end.getMonth() + 2);
       newCredits = 5000;
       planEndDate = end.toISOString();
    } else if (newPlan === 'elite') {
       end.setMonth(end.getMonth() + 6);
       newCredits = 10000;
       planEndDate = end.toISOString();
    } else if (newPlan === 'unlimited') {
       end.setMonth(end.getMonth() + 1); // 1 Month Unlimited
       unlimited = true;
       newCredits = 0;
       planEndDate = end.toISOString();
    } else if (newPlan === 'lifetime') {
       unlimited = true;
       newCredits = 999999;
       planEndDate = null; // Unlimited with no ending date
    } else if (newPlan === 'expired') {
       unlimited = false;
       newCredits = 0;
       end.setTime(Date.now() - 1000); // Already past
       planEndDate = end.toISOString();
    } else {
       newPlan = 'free';
       newCredits = 10;
       planEndDate = null;
    }

    handleUpdateUser(uid, {
       plan: newPlan as any,
       credits: newCredits,
       unlimited,
       planStartDate: start.toISOString(),
       planEndDate
    });
  };

  const handleCalculateTotalImages = async () => {
    setIsCalculatingTotal(true);
    setTotalProcessedImagesGlobal(null);
    try {
      if (allUsers && allUsers.length > 0) {
        const total = allUsers.reduce((acc, user) => acc + (user.totalProcessedImages || 0), 0);
        setTotalProcessedImagesGlobal(total);
      } else {
        const coll = collection(db, 'users');
        const snapshot = await getAggregateFromServer(coll, {
          totalImages: sum('totalProcessedImages')
        });
        recordFirestoreRead('users', 1, 'AdminDashboard:calculateTotalImages:aggregate');
        setTotalProcessedImagesGlobal(snapshot.data().totalImages || 0);
      }
    } catch (e) {
      console.error("Failed to calculate total images:", e);
    } finally {
      setIsCalculatingTotal(false);
    }
  };

  /**
   * CLEAN USER DATA:
   * Replaces every user document in Firestore with ONLY strictly allowlisted fields.
   * Eliminates bloated history arrays, cached appdata, session logs, totalTime, blockedIPs, and telemetry.
   * Preserves user account existence and essential administrative fields.
   */
  const executeCleanUserData = async () => {
    setCleanProgress({
      total: 0,
      current: 0,
      status: 'running',
      message: 'Scanning all user records in Firestore...'
    });

    try {
      const snap = await getDocs(collection(db, 'users'));
      recordFirestoreRead('users', snap.docs.length || 1, 'AdminDashboard:cleanUserData');
      const total = snap.docs.length;
      let count = 0;

      // Group into batches of 400 documents for maximum Firestore efficiency
      const BATCH_SIZE = 400;
      for (let i = 0; i < snap.docs.length; i += BATCH_SIZE) {
        const chunk = snap.docs.slice(i, i + BATCH_SIZE);
        const batch = writeBatch(db);

        for (const d of chunk) {
          count++;
          const raw = d.data();

          // Construct document using ONLY explicit allowlisted essential fields
          const cleanDoc: Record<string, any> = {
            uid: raw.uid || d.id,
            name: raw.name || 'User',
            email: raw.email || '',
            nickname: raw.nickname || '',
            credits: typeof raw.credits === 'number' ? raw.credits : 0,
            totalProcessedImages: typeof raw.totalProcessedImages === 'number' ? raw.totalProcessedImages : 0,
            plan: raw.plan || (raw.unlimited ? (raw.planEndDate ? 'unlimited' : 'lifetime') : 'free'),
            planStartDate: raw.planStartDate || null,
            planEndDate: raw.planEndDate || null,
            unlimited: Boolean(raw.unlimited),
            blocked: Boolean(raw.blocked),
            centralApiAccess: Boolean(raw.centralApiAccess),
            role: raw.role || 'user',
            joinDate: raw.joinDate || raw.createdAt || new Date().toISOString(),
            createdAt: raw.createdAt || raw.joinDate || new Date().toISOString(),
            photoURL: raw.photoURL || '',
            lastActiveAt: raw.lastActiveAt || raw.lastLoginAt || raw.lastSeen || '',
            deviceIds: raw.deviceIds || [],
            devices: raw.devices || [],
            deviceLimitReached: Boolean(raw.deviceLimitReached)
          };

          batch.set(doc(db, 'users', d.id), cleanDoc);
        }

        setCleanProgress({
          total,
          current: count,
          status: 'running',
          message: `Sanitizing documents ${i + 1} to ${count} of ${total}...`
        });

        await batch.commit();
        recordFirestoreWrite('users', chunk.length, 'AdminDashboard:cleanDocBatch');
      }

      setCleanProgress({
        total,
        current: total,
        status: 'done',
        message: `Successfully cleaned all ${total} user documents! All unlisted history, appdata, and telemetry fields have been completely purged.`
      });

      // Clear session cache and reload page 1
      sessionStorage.removeItem('adminCachedUsersByPage');
      setUsersByPage({});
      setLastVisibleByPage({});
      setTimeout(() => {
        fetchPage(1, true);
      }, 1000);

    } catch (e: any) {
      console.error("Error during database cleaning:", e);
      setCleanProgress({
        total: 0,
        current: 0,
        status: 'error',
        message: `Failed to clean database: ${e?.message || 'Unknown error'}`
      });
    }
  };

  const users = usersByPage[currentPage] || [];
  const totalSiteImages = Object.values(usersByPage).flat().reduce((acc, u: any) => acc + (u.totalProcessedImages || 0), 0);

  const filteredUsers = useMemo(() => {
    let list: UserData[] = [];
    const term = searchTerm.trim().toLowerCase();

    if (viewMode === 'all') {
      if (term) {
        list = allUsers.filter(u => 
          (u.email && u.email.toLowerCase().includes(term)) ||
          (u.name && u.name.toLowerCase().includes(term)) ||
          (u.nickname && u.nickname.toLowerCase().includes(term)) ||
          (u.uid && u.uid.toLowerCase().includes(term)) ||
          (u.plan && u.plan.toLowerCase().includes(term))
        );
      } else {
        list = [...allUsers];
      }
    } else {
      if (term) {
        list = users.filter(u => 
          (u.email && u.email.toLowerCase().includes(term)) ||
          (u.name && u.name.toLowerCase().includes(term)) ||
          (u.nickname && u.nickname.toLowerCase().includes(term)) ||
          (u.uid && u.uid.toLowerCase().includes(term)) ||
          (u.plan && u.plan.toLowerCase().includes(term))
        );
      } else {
        list = [...users];
      }
    }

    // Apply plan filter
    if (planFilter === 'active') {
      list = list.filter(u => isUserUnlimitedActive(u));
    } else if (planFilter === 'expired') {
      list = list.filter(u => isUserPlanExpired(u));
    } else if (planFilter === 'free') {
      list = list.filter(u => u.role !== 'admin' && !isUserUnlimitedActive(u) && !isUserPlanExpired(u));
    }

    const getAvgPerDay = (u: UserData) => {
      if (!u.joinDate) return 0;
      const join = new Date(u.joinDate);
      const days = Math.max(1, Math.floor((Date.now() - join.getTime()) / (1000 * 60 * 60 * 24)));
      return Math.round((u.totalProcessedImages || 0) / days);
    };

    switch (sortBy) {
      case 'recent_active':
        // Default: Sort by activity / login / join timestamp descending
        return list.sort((a, b) => {
          const timeA = new Date((a as any).lastActiveAt || (a as any).lastLoginAt || (a as any).lastSeen || a.planStartDate || a.joinDate || 0).getTime();
          const timeB = new Date((b as any).lastActiveAt || (b as any).lastLoginAt || (b as any).lastSeen || b.planStartDate || b.joinDate || 0).getTime();
          if (timeB !== timeA) return timeB - timeA;
          return (b.totalProcessedImages || 0) - (a.totalProcessedImages || 0);
        });
      case 'recently_signed_up':
        // Newest joinDate / createdAt first
        return list.sort((a, b) => {
          const timeA = new Date(a.joinDate || (a as any).createdAt || 0).getTime();
          const timeB = new Date(b.joinDate || (b as any).createdAt || 0).getTime();
          return timeB - timeA;
        });
      case 'top_users':
        // Highest Avg/Day first
        return list.sort((a, b) => getAvgPerDay(b) - getAvgPerDay(a));
      case 'least_active':
        // Lowest Avg/Day first
        return list.sort((a, b) => getAvgPerDay(a) - getAvgPerDay(b));
      case 'plan_active':
        return list.sort((a, b) => {
          const aActive = isUserUnlimitedActive(a);
          const bActive = isUserUnlimitedActive(b);
          if (aActive && !bActive) return -1;
          if (!aActive && bActive) return 1;
          const aScore = isPlanLifetime(a) ? Number.MAX_SAFE_INTEGER : new Date(a.planEndDate || 0).getTime();
          const bScore = isPlanLifetime(b) ? Number.MAX_SAFE_INTEGER : new Date(b.planEndDate || 0).getTime();
          return bScore - aScore;
        });
      case 'plan_expired':
        return list.sort((a, b) => {
          const aExp = isUserPlanExpired(a);
          const bExp = isUserPlanExpired(b);
          if (aExp && !bExp) return -1;
          if (!aExp && bExp) return 1;
          return new Date(b.planEndDate || 0).getTime() - new Date(a.planEndDate || 0).getTime();
        });
      case 'plan_ending_soon':
        return list.sort((a, b) => {
          const aTime = (a.unlimited && !isPlanLifetime(a) && a.planEndDate) ? new Date(a.planEndDate).getTime() : Infinity;
          const bTime = (b.unlimited && !isPlanLifetime(b) && b.planEndDate) ? new Date(b.planEndDate).getTime() : Infinity;
          return aTime - bTime;
        });
      default:
        return list;
    }
  }, [users, allUsers, viewMode, searchTerm, sortBy, planFilter]);

  return (
    <>
    <motion.div 
      initial={{ opacity: 0, y: -20 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 20 }}
      className="flex-1 w-full h-full overflow-y-auto p-4 sm:p-8 custom-scrollbar min-h-0"
    >
      <div className="max-w-7xl mx-auto space-y-8 pb-24">
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
          <h1 className="text-3xl font-bold text-white flex items-center gap-3">
            <Shield className="w-8 h-8 text-emerald-400" />
            Admin Dashboard
          </h1>
          
          <div className="flex flex-wrap items-center gap-4">
            <button
              onClick={handleCalculateTotalImages}
              disabled={isCalculatingTotal}
              className="flex items-center gap-2 bg-emerald-950/40 hover:bg-emerald-900/60 border border-emerald-800/80 rounded-xl px-4 py-2 text-sm font-bold text-emerald-300 transition-colors shadow-lg disabled:opacity-50"
              title="Count total on-site processed images across all users"
            >
              {isCalculatingTotal ? (
                <Loader2 className="w-4 h-4 text-emerald-400 animate-spin" />
              ) : (
                <ImageIcon className="w-4 h-4 text-emerald-400" />
              )}
              {totalProcessedImagesGlobal !== null 
                ? `Total Images: ${totalProcessedImagesGlobal.toLocaleString()}`
                : 'Count Total Processed Images'
              }
            </button>

            <button
              onClick={() => setGlobalNotifModalOpen(true)}
              className="flex items-center gap-2 bg-purple-950/40 hover:bg-purple-900/60 border border-purple-800/80 rounded-xl px-4 py-2 text-sm font-bold text-purple-300 transition-colors shadow-lg"
              title="Broadcast a global announcement to all users"
            >
              <Bell className="w-4 h-4 text-purple-400" />
              Send Notification
            </button>

            <button
              onClick={() => fetchPage(currentPage, true)}
              className="flex items-center gap-2 bg-slate-900/50 hover:bg-slate-800 border border-slate-800 rounded-xl px-4 py-2 text-sm font-bold text-slate-300 transition-colors"
            >
              <RefreshCw className="w-4 h-4 text-purple-400" />
              Refresh Data
            </button>

            <button
              onClick={() => setCleanModalOpen(true)}
              className="flex items-center gap-2 bg-rose-950/40 hover:bg-rose-900/60 border border-rose-800/80 rounded-xl px-4 py-2 text-sm font-bold text-rose-300 transition-colors shadow-lg"
              title="Delete legacy history/appdata bloat from all users while preserving essential accounts"
            >
              <Trash2 className="w-4 h-4 text-rose-400" />
              Clean User Data
            </button>

            <label className="flex items-center gap-2 cursor-pointer bg-slate-900/50 border border-slate-800 rounded-xl px-4 py-2 shadow-lg">
                <input type="checkbox" checked={maintenanceMode} onChange={toggleMaintenance} className="w-4 h-4 accent-red-500" />
                <span className="text-sm font-bold text-red-400">Maintenance Mode</span>
            </label>

            <label className="flex items-center gap-2 cursor-pointer bg-slate-900/50 border border-slate-800 rounded-xl px-4 py-2 shadow-lg">
                <input type="checkbox" checked={centralModeEnabled} onChange={toggleCentralMode} className="w-4 h-4 accent-purple-500" />
                <span className="text-sm font-bold text-purple-400">Central Mode</span>
            </label>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="flex border-b border-slate-800 gap-2 sm:gap-6 overflow-x-auto">
          <button
            onClick={() => setActiveTab('users')}
            className={`flex items-center gap-2.5 pb-3 px-1 font-bold text-sm transition-all border-b-2 whitespace-nowrap ${
              activeTab === 'users'
                ? 'border-purple-500 text-purple-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Users className="w-4 h-4" />
            <span>User Management</span>
          </button>
          
          <button
            onClick={() => {
              setActiveTab('notifications');
              if (serverNotifications.length === 0) {
                fetchServerNotifications();
              }
            }}
            className={`flex items-center gap-2.5 pb-3 px-1 font-bold text-sm transition-all border-b-2 whitespace-nowrap ${
              activeTab === 'notifications'
                ? 'border-purple-500 text-purple-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Bell className="w-4 h-4" />
            <span>Notification Center</span>
            {serverNotifications.length > 0 && (
              <span className="px-2 py-0.5 text-xs rounded-full bg-purple-500/20 text-purple-300 font-mono font-bold">
                {serverNotifications.length}
              </span>
            )}
          </button>

          <button
            onClick={() => {
              setActiveTab('keys');
              if (centralKeys.length === 0) {
                fetchCentralKeys();
              }
            }}
            className={`flex items-center gap-2.5 pb-3 px-1 font-bold text-sm transition-all border-b-2 whitespace-nowrap ${
              activeTab === 'keys'
                ? 'border-purple-500 text-purple-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Key className="w-4 h-4" />
            <span>Central API Keys</span>
          </button>

          <button
            onClick={() => {
              setActiveTab('payments');
              fetchPayments();
            }}
            className={`flex items-center gap-2.5 pb-3 px-1 font-bold text-sm transition-all border-b-2 whitespace-nowrap ${
              activeTab === 'payments'
                ? 'border-purple-500 text-purple-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <CreditCard className="w-4 h-4" />
            <span>Payments & Subscriptions</span>
            {(payments.filter(p => p.status === 'pending').length > 0 || serverNotifications.filter(n => n.type === 'subscription_request' || !!n.paymentId).length > 0) && (
              <span className="px-2 py-0.5 text-xs rounded-full bg-pink-500/20 text-pink-300 border border-pink-500/30 font-mono font-bold">
                {payments.filter(p => p.status === 'pending').length || serverNotifications.filter(n => n.type === 'subscription_request' || !!n.paymentId).length}
              </span>
            )}
          </button>
        </div>

        {/* TAB 1: USER MANAGEMENT */}
        {activeTab === 'users' && (
          <div className="space-y-6">
            <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-6 shadow-xl relative">
              <div className="flex flex-col sm:flex-row justify-between items-stretch sm:items-center gap-4 mb-6">
                <div className="flex-1 flex items-center gap-3 bg-slate-950 p-2 rounded-xl border border-slate-800">
                  <Search className="w-5 h-5 text-slate-500 ml-2 shrink-0" />
                  <input 
                    type="text" 
                    placeholder="Search by name, email, nickname, UID..." 
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
                    className="bg-transparent border-none outline-none text-slate-200 w-full py-1 text-sm placeholder:text-slate-500"
                  />
                  {searchTerm && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchTerm("");
                        if (viewMode === 'paginated') {
                          fetchPage(1, true);
                        }
                      }}
                      className="p-1 text-slate-500 hover:text-slate-300 hover:bg-slate-800 rounded-md transition-colors shrink-0"
                      title="Clear search"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                  <button 
                    onClick={handleSearch}
                    disabled={loading}
                    className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-300 hover:text-white rounded-lg transition-colors shrink-0 flex items-center gap-1.5 disabled:opacity-50"
                  >
                    {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                    <span>Search DB</span>
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-3 shrink-0">
                  <button
                    onClick={() => {
                      if (viewMode === 'paginated') {
                        if (allUsers.length > 0) {
                          // Already cached in memory / session storage! 0 Firestore reads needed
                          setViewMode('all');
                        } else {
                          setAllUsersModalOpen(true);
                        }
                      } else {
                        setViewMode('paginated');
                      }
                    }}
                    className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-2 transition-all border shadow-sm ${
                      viewMode === 'all'
                        ? 'bg-purple-900/60 border-purple-600 text-purple-200 hover:bg-purple-900/80 shadow-purple-900/20'
                        : 'bg-slate-950 hover:bg-slate-900 border-slate-800 text-slate-300 hover:text-white'
                    }`}
                    title={viewMode === 'all' ? "Switch to standard paginated view" : "Fetch all users into a single view"}
                  >
                    <Users className="w-4 h-4 text-purple-400" />
                    <span>{viewMode === 'all' ? 'Paginated View' : 'All Users'}</span>
                    {viewMode === 'all' && (
                      <span className="ml-1 px-1.5 py-0.5 rounded-full bg-purple-500/20 text-[10px] font-mono text-purple-300">
                        {allUsers.length}
                      </span>
                    )}
                  </button>

                  <div className="flex items-center gap-1.5 bg-slate-950 p-1.5 rounded-xl border border-slate-800 shrink-0 text-xs">
                    <span className="text-[11px] font-bold text-slate-400 px-2 uppercase tracking-wider">Plan:</span>
                    <button
                      type="button"
                      onClick={() => setPlanFilter('all')}
                      className={`px-2.5 py-1 rounded-lg font-bold transition-all ${
                        planFilter === 'all'
                          ? 'bg-purple-600 text-white shadow-sm'
                          : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
                      }`}
                    >
                      All
                    </button>
                    <button
                      type="button"
                      onClick={() => setPlanFilter('active')}
                      className={`px-2.5 py-1 rounded-lg font-bold transition-all flex items-center gap-1 ${
                        planFilter === 'active'
                          ? 'bg-emerald-600 text-white shadow-sm'
                          : 'text-emerald-400 hover:text-emerald-300 hover:bg-slate-900'
                      }`}
                    >
                      <ShieldCheck className="w-3.5 h-3.5" />
                      <span>Active</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setPlanFilter('expired')}
                      className={`px-2.5 py-1 rounded-lg font-bold transition-all flex items-center gap-1 ${
                        planFilter === 'expired'
                          ? 'bg-rose-600 text-white shadow-sm'
                          : 'text-rose-400 hover:text-rose-300 hover:bg-slate-900'
                      }`}
                    >
                      <AlertTriangle className="w-3.5 h-3.5" />
                      <span>Expired</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setPlanFilter('free')}
                      className={`px-2.5 py-1 rounded-lg font-bold transition-all ${
                        planFilter === 'free'
                          ? 'bg-slate-700 text-white shadow-sm'
                          : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
                      }`}
                    >
                      Free/Trial
                    </button>
                  </div>

                  <div className="flex items-center gap-2 bg-slate-950 p-2 px-3.5 rounded-xl border border-slate-800 shrink-0">
                    <ArrowUpDown className="w-4 h-4 text-purple-400 shrink-0" />
                    <span className="text-xs font-bold text-slate-400 whitespace-nowrap">Sort By:</span>
                    <select
                      value={sortBy}
                      onChange={(e) => setSortBy(e.target.value as SortOption)}
                      className="bg-transparent border-none outline-none text-xs font-bold text-purple-300 cursor-pointer pr-1"
                    >
                      <option value="recent_active" className="bg-slate-900 text-slate-200">Recent Active Users</option>
                      <option value="plan_ending_soon" className="bg-slate-900 text-slate-200">Plan Ending Soonest</option>
                      <option value="plan_active" className="bg-slate-900 text-slate-200">Plan Active (Unlimited)</option>
                      <option value="plan_expired" className="bg-slate-900 text-slate-200">Plan Expired (0 Credits)</option>
                      <option value="recently_signed_up" className="bg-slate-900 text-slate-200">Recently Signed Up</option>
                      <option value="top_users" className="bg-slate-900 text-slate-200">Top Users</option>
                      <option value="least_active" className="bg-slate-900 text-slate-200">Least Active Users</option>
                    </select>
                  </div>
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-800 text-slate-400 text-sm">
                      <th className="pb-3 font-semibold w-16">Rank</th>
                      <th className="pb-3 font-semibold w-1/4">User</th>
                      <th className="pb-3 font-semibold">Nickname</th>
                      <th className="pb-3 font-semibold">Credits</th>
                      <th className="pb-3 font-semibold">Plan & Ending Date</th>
                      <th className="pb-3 font-semibold">Central API</th>
                      <th className="pb-3 font-semibold">Devices (Max 2)</th>
                      <th className="pb-3 font-semibold">Processed</th>
                      <th className="pb-3 font-semibold">Avg/Day</th>
                      <th className="pb-3 font-semibold">Status</th>
                      <th className="pb-3 font-semibold text-right pr-3">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800">
                    {(loading || isFetchingAllUsers) ? (
                      <tr>
                        <td colSpan={11} className="py-12 text-center text-slate-400">
                          <div className="flex flex-col items-center justify-center gap-3">
                            <Loader2 className="w-6 h-6 animate-spin text-purple-400" />
                            <span className="text-sm font-medium">
                              {isFetchingAllUsers ? 'Retrieving all user accounts from database...' : 'Loading users...'}
                            </span>
                          </div>
                        </td>
                      </tr>
                    ) : filteredUsers.length === 0 ? (
                      <tr><td colSpan={11} className="py-8 text-center text-slate-500">No users found.</td></tr>
                    ) : (
                      filteredUsers.map((user, index) => {
                            const rank = viewMode === 'all' ? index + 1 : (currentPage - 1) * 5 + index + 1;
                            let avgPerDay = 0;
                            if (user.joinDate) {
                              const joinDate = new Date(user.joinDate);
                              const days = Math.max(1, Math.floor((Date.now() - joinDate.getTime()) / (1000 * 60 * 60 * 24)));
                              avgPerDay = Math.round((user.totalProcessedImages || 0) / days);
                            }
                            const registeredDevicesCount = Array.isArray(user.deviceIds) ? user.deviceIds.length : 0;
                            return (
                          <tr key={user.uid} className="hover:bg-slate-800/30 transition-colors">
                            <td className="py-4 font-bold text-slate-400">#{rank}</td>
                            <td className="py-4">
                              <div className="flex items-center gap-3">
                                <img src={user.photoURL || 'https://via.placeholder.com/32'} alt="" className="w-8 h-8 rounded-full" />
                                <div>
                                  <div className="font-medium text-slate-200">{user.name || 'User'}</div>
                                  <div className="text-xs text-slate-500">{user.email}</div>
                                </div>
                              </div>
                            </td>
                            
                            <td className="py-4 text-slate-300">
                               <input 
                                  type="text" 
                                  value={user.nickname || ''}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    if (viewMode === 'all') {
                                      setAllUsers(prev => prev.map(u => u.uid === user.uid ? { ...u, nickname: val } : u));
                                    } else {
                                      setUsersByPage(prev => ({...prev, [currentPage]: (prev[currentPage] || []).map(u => u.uid === user.uid ? {...u, nickname: val} : u)}));
                                    }
                                  }}
                                  onBlur={(e) => handleUpdateUser(user.uid, { nickname: e.target.value })}
                                  className="w-24 bg-slate-950 border border-slate-700 rounded px-2 py-1 text-sm outline-none focus:border-purple-500"
                               />
                            </td>
                            
                            <td className="py-4 text-slate-300 font-mono">
                                <input 
                                  type="number" 
                                  value={user.credits}
                                  onChange={(e) => {
                                    const val = parseInt(e.target.value) || 0;
                                    if (viewMode === 'all') {
                                      setAllUsers(prev => prev.map(u => u.uid === user.uid ? { ...u, credits: val } : u));
                                    } else {
                                      setUsersByPage(prev => ({...prev, [currentPage]: (prev[currentPage] || []).map(u => u.uid === user.uid ? {...u, credits: val} : u)}));
                                    }
                                  }}
                                  onBlur={(e) => handleUpdateUser(user.uid, { credits: parseInt(e.target.value) || 0 })}
                                  className="w-20 bg-slate-950 border border-slate-700 rounded px-2 py-1 text-sm outline-none focus:border-purple-500"
                                />
                            </td>
                            
                            <td className="py-4">
                              <div className="flex flex-col gap-1.5 min-w-[205px]">
                                {/* Plan Badge & Expiry Details */}
                                {user.role === 'admin' ? (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-bold bg-purple-500/20 text-purple-300 border border-purple-500/30 w-fit">
                                    <Shield className="w-3 h-3 text-purple-400" />
                                    Admin (Unlimited)
                                  </span>
                                ) : isPlanLifetime(user) ? (
                                  <div className="space-y-0.5">
                                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 w-fit">
                                      <ShieldCheck className="w-3 h-3 text-emerald-400 shrink-0" />
                                      Plan Active · Unlimited
                                    </span>
                                    <div className="text-[11px] font-mono text-emerald-400 font-bold">
                                      Lifetime · No Ending Date
                                    </div>
                                    {user.planStartDate && (
                                      <div className="text-[10px] text-slate-500 tabular-nums">
                                        Started: {formatExpiryDate(user.planStartDate)}
                                      </div>
                                    )}
                                  </div>
                                ) : (user.unlimited && user.planEndDate && new Date(user.planEndDate).getTime() > Date.now()) ? (
                                  <div className="space-y-0.5">
                                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 w-fit tabular-nums">
                                      <ShieldCheck className="w-3 h-3 text-emerald-400 shrink-0" />
                                      Plan Active ({Math.max(0, Math.ceil((new Date(user.planEndDate).getTime() - Date.now()) / (1000 * 60 * 60 * 24)))}d left)
                                    </span>
                                    <div className="text-[11px] font-mono text-emerald-400 font-bold tabular-nums">
                                      Ends: {formatExpiryDate(user.planEndDate)}
                                    </div>
                                    {user.planStartDate && (
                                      <div className="text-[10px] text-slate-500 tabular-nums">
                                        Started: {formatExpiryDate(user.planStartDate)}
                                      </div>
                                    )}
                                  </div>
                                ) : isUserPlanExpired(user) ? (
                                  <div className="space-y-0.5">
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/20 text-rose-300 border border-rose-500/40 w-fit">
                                      <AlertTriangle className="w-3 h-3 text-rose-400 shrink-0" />
                                      Plan Expired (0 cr)
                                    </span>
                                    <div className="text-[11px] font-mono text-rose-400/90 font-medium tabular-nums">
                                      Ended: {formatExpiryDate(user.planEndDate)}
                                    </div>
                                  </div>
                                ) : (
                                  <div className="space-y-0.5">
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-slate-800 text-slate-400 border border-slate-700 w-fit tabular-nums">
                                      Trial ({user.credits ?? 0} cr)
                                    </span>
                                    <div className="text-[10px] text-slate-500">
                                      No ending date
                                    </div>
                                  </div>
                                )}

                                {/* Admin Plan Changer Dropdown */}
                                <div className="flex items-center gap-1 pt-0.5">
                                  <select
                                    value={
                                      user.role === 'admin'
                                        ? 'lifetime'
                                        : isUserPlanExpired(user)
                                        ? 'expired'
                                        : isPlanLifetime(user)
                                        ? 'lifetime'
                                        : user.unlimited
                                        ? 'unlimited'
                                        : (user.plan || 'free')
                                    }
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      if (val === 'expired') {
                                        setUserToResetPlan(user);
                                      } else {
                                        handlePlanChange(user.uid, val);
                                      }
                                    }}
                                    disabled={user.role === 'admin'}
                                    className="bg-slate-950 border border-slate-700 rounded px-1.5 py-0.5 text-xs outline-none text-slate-300 capitalize disabled:opacity-50 cursor-pointer"
                                    title="Quick change or reset plan"
                                  >
                                    <option value="free">Free (10 cr)</option>
                                    <option value="unlimited">Unlimited (1 Month)</option>
                                    <option value="lifetime">Unlimited (No Ending Date)</option>
                                    <option value="starter">Starter (2,000 cr)</option>
                                    <option value="pro">Pro (5,000 cr)</option>
                                    <option value="elite">Elite (10,000 cr)</option>
                                    <option value="expired">Reset to Zero (Expired)</option>
                                  </select>
                                </div>
                              </div>
                            </td>
                            
                            <td className="py-4">
                               <label className="flex items-center gap-1.5 cursor-pointer select-none">
                                 <input 
                                   type="checkbox" 
                                   checked={user.role === 'admin' || user.centralApiAccess === true}
                                   onChange={(e) => {
                                     const val = e.target.checked;
                                     if (viewMode === 'all') {
                                       setAllUsers(prev => prev.map(u => u.uid === user.uid ? { ...u, centralApiAccess: val } : u));
                                     } else {
                                       setUsersByPage(prev => ({
                                         ...prev, 
                                         [currentPage]: (prev[currentPage] || []).map(u => u.uid === user.uid ? { ...u, centralApiAccess: val } : u)
                                       }));
                                     }
                                     handleUpdateUser(user.uid, { centralApiAccess: val });
                                   }}
                                   disabled={user.role === 'admin'}
                                   className="w-4 h-4 accent-purple-600 cursor-pointer disabled:opacity-75 disabled:cursor-not-allowed"
                                 />
                                 <span className="text-xs">
                                   {user.role === 'admin' || user.centralApiAccess ? (
                                     <span className="text-purple-400 font-semibold flex items-center gap-1">
                                       <Zap className="w-3 h-3 text-purple-400 shrink-0" /> Granted
                                     </span>
                                   ) : (
                                     <span className="text-slate-500 font-medium">Locked</span>
                                   )}
                                 </span>
                               </label>
                            </td>

                            <td className="py-4">
                              <div className="flex items-center gap-2">
                                <span className={`text-xs font-semibold px-2 py-0.5 rounded-full border flex items-center gap-1 ${
                                  user.role === 'admin'
                                    ? 'bg-purple-500/10 text-purple-300 border-purple-500/20'
                                    : registeredDevicesCount >= 2 
                                    ? 'bg-rose-500/10 text-rose-300 border-rose-500/20' 
                                    : registeredDevicesCount === 1
                                    ? 'bg-indigo-500/10 text-indigo-300 border-indigo-500/20'
                                    : 'bg-slate-800 text-slate-400 border-slate-700'
                                }`}>
                                  {user.role === 'admin' ? (
                                    <span>Admin (Bypass)</span>
                                  ) : (
                                    <>
                                      <Smartphone className="w-3 h-3" />
                                      <span>{registeredDevicesCount}/2</span>
                                    </>
                                  )}
                                </span>
                                {registeredDevicesCount > 0 && user.role !== 'admin' && (
                                  <button
                                    type="button"
                                    onClick={() => handleResetUserDevices(user)}
                                    className="p-1 hover:bg-slate-800 text-slate-400 hover:text-amber-300 rounded transition-colors"
                                    title={`Reset device slots for ${user.name || user.email}`}
                                  >
                                    <RefreshCw className="w-3 h-3" />
                                  </button>
                                )}
                              </div>
                            </td>

                            <td className="py-4 font-bold text-white">
                              {(user.totalProcessedImages || 0).toLocaleString()}
                            </td>
                            <td className="py-4 text-emerald-400 font-medium">
                              {avgPerDay.toLocaleString()}/d
                            </td>
                            
                            <td className="py-4">
                                <label className="flex items-center gap-2 cursor-pointer">
                                  <input 
                                    type="checkbox" 
                                    checked={user.blocked || false}
                                    onChange={(e) => handleUpdateUser(user.uid, { blocked: e.target.checked })}
                                    disabled={user.uid === currentAdmin?.uid}
                                    className="w-4 h-4 accent-red-500 disabled:opacity-50 disabled:cursor-not-allowed"
                                  />
                                  <span className="text-sm text-slate-400">{user.blocked ? <span className="text-red-400">Blocked</span> : <span className="text-emerald-400">Active</span>}</span>
                                </label>
                            </td>

                            <td className="py-4 text-right pr-3">
                              <div className="flex items-center justify-end gap-1.5">
                                {/* Reset Plan to Zero Button */}
                                <button
                                  type="button"
                                  onClick={() => setUserToResetPlan(user)}
                                  disabled={user.role === 'admin'}
                                  className="p-1.5 bg-amber-950/40 hover:bg-amber-900/60 border border-amber-800/60 hover:border-amber-600 text-amber-400 hover:text-amber-300 rounded-lg transition-all shadow-sm disabled:opacity-30 disabled:cursor-not-allowed inline-flex items-center justify-center group"
                                  title={user.role === 'admin' ? "Admin plan cannot be reset" : `Reset plan to 0 credits for ${user.name || user.email}`}
                                >
                                  <RotateCcw className="w-4 h-4 group-hover:-rotate-90 transition-transform" />
                                </button>

                                {registeredDevicesCount > 0 && user.role !== 'admin' && (
                                  <button
                                    type="button"
                                    onClick={() => handleResetUserDevices(user)}
                                    className="p-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-amber-300 border border-slate-700 rounded-lg transition-all shadow-sm"
                                    title={`Reset device slots for ${user.name || user.email}`}
                                  >
                                    <RefreshCw className="w-3.5 h-3.5" />
                                  </button>
                                )}
                                <button 
                                  onClick={() => setUserToDelete(user)}
                                  disabled={user.uid === currentAdmin?.uid}
                                  className="p-1.5 bg-rose-950/40 hover:bg-rose-900/60 border border-rose-800/60 hover:border-rose-600 text-rose-400 hover:text-rose-300 rounded-lg transition-all shadow-sm disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:bg-rose-950/40 inline-flex items-center justify-center group"
                                  title={user.uid === currentAdmin?.uid ? "You cannot delete your own admin account" : `Delete ${user.name || user.email || 'user'} from database`}
                                >
                                  <Trash2 className="w-4 h-4 group-hover:scale-110 transition-transform" />
                                </button>
                              </div>
                            </td>
                          </tr>
                      );
                    })
                    )}
                  </tbody>
                </table>
              </div>

              {viewMode === 'all' ? (
                <div className="flex flex-col sm:flex-row justify-between items-center mt-6 pt-4 border-t border-slate-800 text-xs text-slate-400 gap-3">
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-purple-400"></span>
                    <span>
                      {searchTerm.trim() ? (
                        <>Matching <strong className="text-purple-300 font-semibold">{filteredUsers.length}</strong> of {allUsers.length} total user accounts</>
                      ) : (
                        <>Showing all <strong className="text-purple-300 font-semibold">{filteredUsers.length}</strong> loaded user accounts on a single page</>
                      )}
                    </span>
                  </div>
                  <button
                    onClick={() => setViewMode('paginated')}
                    className="px-4 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg font-semibold transition-colors"
                  >
                    Switch back to Paginated View
                  </button>
                </div>
              ) : searchTerm.trim() ? (
                <div className="flex flex-col sm:flex-row justify-between items-center mt-6 pt-4 border-t border-slate-800 text-xs text-slate-400 gap-3">
                  <div className="flex items-center gap-2">
                    <Search className="w-4 h-4 text-purple-400" />
                    <span>
                      Found <strong className="text-purple-300 font-semibold">{filteredUsers.length}</strong> matching user{filteredUsers.length === 1 ? '' : 's'} for "<span className="text-slate-200">{searchTerm}</span>"
                    </span>
                  </div>
                  <button
                    onClick={() => {
                      setSearchTerm("");
                      fetchPage(1, true);
                    }}
                    className="px-4 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg font-semibold transition-colors"
                  >
                    Clear Search & View All
                  </button>
                </div>
              ) : (
                <div className="flex justify-center mt-6 items-center gap-4">
                    <button 
                      onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                      disabled={currentPage === 1 || loading}
                      className="px-6 py-2 bg-slate-800 hover:bg-slate-700 rounded-xl font-bold text-sm text-slate-300 transition-colors disabled:opacity-50"
                    >
                        Previous
                    </button>
                    <span className="text-slate-400 text-sm font-bold">Page {currentPage}</span>
                    <button 
                      onClick={() => setCurrentPage(p => p + 1)}
                      disabled={users.length < 5 || loading}
                      className="px-6 py-2 bg-slate-800 hover:bg-slate-700 rounded-xl font-bold text-sm text-slate-300 transition-colors disabled:opacity-50"
                    >
                        Next
                    </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 2: NOTIFICATION CENTER (Server Management) */}
        {activeTab === 'notifications' && (
          <div className="space-y-6 animate-in fade-in duration-200">
            {/* KPI Stat Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 shadow-lg">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">Active on Server</span>
                  <div className="w-8 h-8 rounded-lg bg-purple-500/10 flex items-center justify-center text-purple-400">
                    <Bell className="w-4 h-4" />
                  </div>
                </div>
                <div className="text-2xl font-bold text-white mt-2">{serverNotifications.length}</div>
                <div className="text-xs text-slate-500 mt-1">Live Firestore notification documents</div>
              </div>

              <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 shadow-lg">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">Global Announcements</span>
                  <div className="w-8 h-8 rounded-lg bg-emerald-500/10 flex items-center justify-center text-emerald-400">
                    <Globe className="w-4 h-4" />
                  </div>
                </div>
                <div className="text-2xl font-bold text-emerald-400 mt-2">
                  {serverNotifications.filter(n => n.targetUid === 'all').length}
                </div>
                <div className="text-xs text-slate-500 mt-1">Broadcasts visible to all users</div>
              </div>

              <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 shadow-lg">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">Signup Alerts</span>
                  <div className="w-8 h-8 rounded-lg bg-blue-500/10 flex items-center justify-center text-blue-400">
                    <UserPlus className="w-4 h-4" />
                  </div>
                </div>
                <div className="text-2xl font-bold text-blue-400 mt-2">
                  {serverNotifications.filter(n => n.targetUid === 'admin').length}
                </div>
                <div className="text-xs text-slate-500 mt-1">New user registration notifications</div>
              </div>
            </div>

            {/* Management Panel */}
            <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-6">
              {/* Header & Filter Controls */}
              <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 pb-4 border-b border-slate-800">
                <div className="flex items-center gap-2">
                  {[
                    { id: 'all', label: `All (${serverNotifications.length})` },
                    { id: 'payments', label: `Subscriptions (${serverNotifications.filter(n => n.type === 'subscription_request' || !!n.paymentId).length})` },
                    { id: 'global', label: `Global (${serverNotifications.filter(n => n.targetUid === 'all').length})` },
                    { id: 'signups', label: `Signups (${serverNotifications.filter(n => n.targetUid === 'admin' && n.type !== 'subscription_request' && !n.paymentId).length})` },
                  ].map(f => (
                    <button
                      key={f.id}
                      onClick={() => setNotifFilter(f.id as any)}
                      className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all ${
                        notifFilter === f.id
                          ? 'bg-purple-600 text-white shadow-md shadow-purple-900/30'
                          : 'bg-slate-950 border border-slate-800 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-3 w-full sm:w-auto">
                  <button
                    onClick={() => fetchServerNotifications(true)}
                    disabled={loadingNotifs}
                    className="flex items-center gap-2 px-3.5 py-2 bg-slate-950 hover:bg-slate-800 border border-slate-800 rounded-xl text-xs font-bold text-slate-300 transition-colors disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 text-purple-400 ${loadingNotifs ? 'animate-spin' : ''}`} />
                    <span>Refresh</span>
                  </button>

                  <button
                    onClick={() => setGlobalNotifModalOpen(true)}
                    className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-purple-600 to-emerald-600 hover:from-purple-500 hover:to-emerald-500 text-white rounded-xl text-xs font-bold transition-all shadow-md shadow-purple-900/30"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>Send Announcement</span>
                  </button>
                </div>
              </div>

              {/* Notifications List */}
              {loadingNotifs ? (
                <div className="py-16 text-center text-slate-500 flex flex-col items-center justify-center gap-3">
                  <Loader2 className="w-6 h-6 text-purple-400 animate-spin" />
                  <span className="text-sm font-medium">Loading notifications from server...</span>
                </div>
              ) : serverNotifications.length === 0 ? (
                <div className="py-16 text-center text-slate-500 flex flex-col items-center justify-center gap-3">
                  <div className="w-12 h-12 rounded-2xl bg-slate-950 border border-slate-800 flex items-center justify-center text-slate-600">
                    <CheckCircle2 className="w-6 h-6 text-emerald-500/50" />
                  </div>
                  <div className="font-bold text-slate-300 text-base">No Active Notifications on Server</div>
                  <div className="text-xs text-slate-500 max-w-sm">
                    All notifications have been viewed or deleted. Use "Send Announcement" above to broadcast a notice to all users.
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3">
                  {serverNotifications
                    .filter(n => {
                      if (notifFilter === 'global') return n.targetUid === 'all';
                      if (notifFilter === 'signups') return n.targetUid === 'admin' && n.type !== 'subscription_request' && !n.paymentId;
                      if (notifFilter === 'payments') return n.type === 'subscription_request' || !!n.paymentId;
                      return true;
                    })
                    .map(n => {
                      const isGlobal = n.targetUid === 'all';
                      const isSubscription = n.type === 'subscription_request' || !!n.paymentId;
                      const isDeleting = deletingNotifId === n.id;
                      const paymentTargetId = n.paymentId || n.id.replace('notif_', '');
                      const isApproving = approvingPaymentId === paymentTargetId;
                      return (
                        <div
                          key={n.id}
                          className={`border rounded-xl p-4 transition-all duration-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4 group ${
                            isSubscription 
                              ? 'bg-slate-950/90 border-pink-500/30 hover:border-pink-500/50' 
                              : 'bg-slate-950/70 border-slate-800/90 hover:border-slate-700/80'
                          }`}
                        >
                          <div className="space-y-1.5 flex-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              {/* Type Badge */}
                              <span className={`inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-md ${
                                isSubscription
                                  ? 'bg-pink-500/20 text-pink-300 border border-pink-500/30'
                                  : isGlobal
                                    ? (n.type === 'warning' ? 'bg-amber-500/10 text-amber-400 border border-amber-500/20' : n.type === 'success' ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' : 'bg-blue-500/10 text-blue-400 border border-blue-500/20')
                                    : 'bg-purple-500/10 text-purple-400 border border-purple-500/20'
                              }`}>
                                {isSubscription ? (
                                  <CreditCard className="w-3 h-3 text-pink-400" />
                                ) : isGlobal ? (
                                  n.type === 'warning' ? <AlertTriangle className="w-3 h-3" /> :
                                  n.type === 'success' ? <CheckCircle className="w-3 h-3" /> :
                                  <Info className="w-3 h-3" />
                                ) : (
                                  <UserPlus className="w-3 h-3" />
                                )}
                                <span className="capitalize">{isSubscription ? 'Subscription (৳200)' : n.type || 'Notice'}</span>
                              </span>

                              {/* Target Badge */}
                              <span className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-md ${
                                isSubscription 
                                  ? 'bg-purple-500/20 text-purple-300 border border-purple-500/30'
                                  : isGlobal ? 'bg-emerald-500/10 text-emerald-300' : 'bg-slate-800 text-slate-400'
                              }`}>
                                {isSubscription ? (
                                  <span className="font-bold">1 Month Unlimited</span>
                                ) : isGlobal ? (
                                  <>
                                    <Globe className="w-3 h-3 text-emerald-400" />
                                    <span>Global (All Users)</span>
                                  </>
                                ) : (
                                  <>
                                    <Shield className="w-3 h-3 text-purple-400" />
                                    <span>Admin Only</span>
                                  </>
                                )}
                              </span>

                              {/* Method Badge if Payment */}
                              {n.method && (
                                <span className={`text-[10px] font-bold px-2 py-0.5 rounded uppercase ${
                                  n.method === 'nagad' ? 'bg-[#F7941D]/20 text-[#F7941D]' : 'bg-[#E2136E]/20 text-[#E2136E]'
                                }`}>
                                  {n.method}
                                </span>
                              )}

                              {/* Timestamp */}
                              <span className="text-[11px] text-slate-500">
                                {n.createdAt ? new Date(n.createdAt).toLocaleString() : 'Unknown date'}
                              </span>
                            </div>

                            <div className="font-bold text-sm text-slate-200 truncate flex items-center gap-2">
                              <span>{n.userName || (isSubscription ? 'Subscription Payment' : isGlobal ? 'Global Notice' : 'New User Signup')}</span>
                              {n.trxId && (
                                <span className="font-mono text-xs text-yellow-300 bg-slate-900 px-2 py-0.5 rounded border border-yellow-500/20">
                                  TrxID: {n.trxId}
                                </span>
                              )}
                            </div>

                            <div className="text-xs text-slate-400 line-clamp-2 leading-relaxed">
                              {n.message}
                            </div>

                            {n.userEmail && (
                              <div className="text-[11px] text-purple-300 font-mono pt-0.5">
                                User Email: {n.userEmail}
                              </div>
                            )}
                          </div>

                          {/* Action Buttons */}
                          <div className="flex items-center gap-2 shrink-0 pt-2 sm:pt-0 border-t sm:border-t-0 border-slate-850">
                            {/* Direct Plan Approval Button */}
                            {isSubscription && (
                              <button
                                onClick={() => handleAdminApprovePayment({
                                  id: paymentTargetId,
                                  userId: n.userUid,
                                  userEmail: n.userEmail,
                                  userName: n.userName,
                                  trxId: n.trxId,
                                  amount: n.amount,
                                  method: n.method
                                })}
                                disabled={isApproving}
                                className="px-3 py-1.5 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 disabled:opacity-50 text-white rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all shadow-md shadow-emerald-950/40 cursor-pointer"
                                title="Approve 1 Month Unlimited Plan immediately"
                              >
                                {isApproving ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <CheckCircle2 className="w-3.5 h-3.5" />
                                )}
                                <span>Approve Plan</span>
                              </button>
                            )}

                            <button
                              onClick={() => setViewingAdminNotif(n)}
                              className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 border border-slate-800 hover:border-slate-700 text-slate-300 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors"
                              title="Preview notification"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              <span>View</span>
                            </button>

                            <button
                              onClick={() => handleDeleteServerNotif(n.id)}
                              disabled={isDeleting}
                              className="px-3 py-1.5 bg-rose-950/40 hover:bg-rose-900/60 border border-rose-800/60 text-rose-300 hover:text-rose-200 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors shadow-sm disabled:opacity-50"
                              title="Delete permanently from Firestore server"
                            >
                              {isDeleting ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Trash2 className="w-3.5 h-3.5 text-rose-400" />
                              )}
                              <span>Delete</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                </div>
              )}
            </div>
          </div>
        )}

      {/* Clean Database Modal */}
      {cleanModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
           <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 max-w-lg w-full shadow-2xl relative">
              <div className="flex items-center gap-3 mb-4">
                 <Trash2 className="w-6 h-6 text-rose-400" />
                 <h3 className="text-xl font-bold text-white">Clean User Database</h3>
              </div>

              <p className="text-sm text-slate-300 mb-4 leading-relaxed">
                This process purges bloated history logs, appdata configuration caches, and legacy telemetry from user documents in Firestore, replacing them with a strictly allowlisted account schema.
              </p>

              <div className="bg-slate-950 p-4 rounded-xl border border-slate-800/80 mb-6 space-y-2 text-xs">
                <div className="text-emerald-400 font-semibold flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4" />
                  Preserved Allowlist Fields:
                </div>
                <div className="text-slate-400 pl-6">
                  uid, name, email, nickname, credits, totalProcessedImages, plan, planStartDate, planEndDate, unlimited, blocked, role, joinDate / createdAt, photoURL.
                </div>

                <div className="text-rose-400 font-semibold flex items-center gap-2 mt-3">
                  <Trash2 className="w-4 h-4" />
                  Purged Unlisted Data:
                </div>
                <div className="text-slate-400 pl-6">
                  Embedded <code className="text-rose-300">history</code> arrays (1,000+ items per user), <code className="text-rose-300">appdata</code> config maps, <code className="text-rose-300">totalTime</code>, <code className="text-rose-300">blockedIPs</code>, and raw telemetry.
                </div>
              </div>

              {cleanProgress.status === 'running' && (
                <div className="mb-6 space-y-2">
                  <div className="flex items-center justify-between text-xs text-slate-400">
                    <span className="flex items-center gap-2 text-purple-400 font-semibold">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Sanitizing documents...
                    </span>
                    <span>{cleanProgress.current} / {cleanProgress.total}</span>
                  </div>
                  <div className="w-full h-2 bg-slate-950 rounded-full overflow-hidden border border-slate-800">
                    <div 
                      className="h-full bg-gradient-to-r from-purple-500 to-rose-500 transition-all duration-300"
                      style={{ width: `${cleanProgress.total ? (cleanProgress.current / cleanProgress.total) * 100 : 0}%` }}
                    />
                  </div>
                  <p className="text-xs text-slate-400">{cleanProgress.message}</p>
                </div>
              )}

              {cleanProgress.status === 'done' && (
                <div className="mb-6 p-3 bg-emerald-500/10 border border-emerald-500/30 rounded-xl text-xs text-emerald-400">
                  {cleanProgress.message}
                </div>
              )}

              {cleanProgress.status === 'error' && (
                <div className="mb-6 p-3 bg-rose-500/10 border border-rose-500/30 rounded-xl text-xs text-rose-400">
                  {cleanProgress.message}
                </div>
              )}

               <div className="flex gap-3 justify-end">
                 <button 
                   onClick={() => {
                     setCleanModalOpen(false);
                     setCleanProgress({ total: 0, current: 0, status: 'idle', message: '' });
                   }} 
                   disabled={cleanProgress.status === 'running'}
                   className="px-4 py-2 bg-slate-800 text-slate-300 rounded-xl hover:bg-slate-700 font-semibold text-sm disabled:opacity-50"
                 >
                   {cleanProgress.status === 'done' ? 'Close' : 'Cancel'}
                 </button>
                 {cleanProgress.status !== 'done' && (
                   <button 
                     onClick={executeCleanUserData} 
                     disabled={cleanProgress.status === 'running'} 
                     className="px-4 py-2 bg-rose-600 hover:bg-rose-500 text-white rounded-xl font-bold text-sm flex items-center gap-2 transition-colors disabled:opacity-50"
                   >
                     {cleanProgress.status === 'running' ? (
                       <>
                         <Loader2 className="w-4 h-4 animate-spin" />
                         Cleaning...
                       </>
                     ) : (
                       <>
                         <Trash2 className="w-4 h-4" />
                         Start Clean Data
                       </>
                     )}
                   </button>
                 )}
              </div>
           </div>
        </div>
      )}

      {/* Global Notification Composer Modal */}
      {globalNotifModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-in fade-in duration-150">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 max-w-lg w-full shadow-2xl space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-2.5 text-purple-400 font-bold text-lg">
                <Bell className="w-5 h-5" />
                <span>Send Global Notification</span>
              </div>
              <button
                onClick={() => setGlobalNotifModalOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-4">
              {/* Type / Category Selector */}
              <div>
                <label className="block text-xs font-semibold text-slate-400 mb-1.5">Notification Category</label>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { id: 'info', label: 'Info', icon: Info, color: 'text-blue-400 border-blue-500/40 bg-blue-950/30' },
                    { id: 'warning', label: 'Warning', icon: AlertTriangle, color: 'text-amber-400 border-amber-500/40 bg-amber-950/30' },
                    { id: 'success', label: 'Success', icon: CheckCircle, color: 'text-emerald-400 border-emerald-500/40 bg-emerald-950/30' },
                  ].map(t => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setGlobalNotifType(t.id)}
                      className={`flex items-center justify-center gap-2 py-2 px-3 rounded-xl border text-xs font-bold transition-all ${
                        globalNotifType === t.id
                          ? `${t.color} ring-1 ring-white/20 shadow-md`
                          : 'border-slate-800 bg-slate-950/50 text-slate-400 hover:bg-slate-800/50'
                      }`}
                    >
                      <t.icon className="w-3.5 h-3.5" />
                      <span>{t.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Title input */}
              <div>
                <label className="block text-xs font-semibold text-slate-400 mb-1.5">
                  Notification Title <span className="text-slate-500 font-normal">(Optional)</span>
                </label>
                <input
                  type="text"
                  placeholder="e.g. System Update, Maintenance Notice..."
                  value={globalNotifTitle}
                  onChange={(e) => setGlobalNotifTitle(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2.5 text-sm text-slate-200 outline-none focus:border-purple-500 transition-colors"
                />
              </div>

              {/* Message input */}
              <div>
                <label className="block text-xs font-semibold text-slate-400 mb-1.5">
                  Notification Message <span className="text-rose-400">*</span>
                </label>
                <textarea
                  rows={4}
                  placeholder="Write your announcement to all users here..."
                  value={globalNotifMessage}
                  onChange={(e) => setGlobalNotifMessage(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl p-3.5 text-sm text-slate-200 outline-none focus:border-purple-500 transition-colors custom-scrollbar resize-none leading-relaxed"
                />
              </div>

              {/* Live Preview */}
              <div>
                <label className="block text-xs font-semibold text-slate-400 mb-1.5">Live User Preview</label>
                <div className="p-3.5 rounded-xl border border-slate-800 bg-gradient-to-r from-purple-900/30 to-emerald-900/10 shadow-[inset_3px_0_0_0_#a855f7]">
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <div className={`flex items-center gap-1.5 text-xs font-semibold ${
                      globalNotifType === 'warning' ? 'text-amber-400' : globalNotifType === 'success' ? 'text-emerald-400' : 'text-blue-400'
                    }`}>
                      {globalNotifType === 'warning' ? <AlertTriangle className="w-3.5 h-3.5" /> : globalNotifType === 'success' ? <CheckCircle className="w-3.5 h-3.5" /> : <Info className="w-3.5 h-3.5" />}
                      <span>{globalNotifTitle.trim() || 'Global Notice'}</span>
                    </div>
                    <span className="text-[10px] text-purple-300 font-medium px-1.5 py-0.5 rounded bg-purple-500/20">
                      View
                    </span>
                  </div>
                  <div className="text-xs text-purple-50 leading-relaxed whitespace-pre-line">
                    {globalNotifMessage.trim() || 'Your notification text will appear here...'}
                  </div>
                  <div className="text-[10px] text-slate-500 pt-1.5 mt-1.5 border-t border-slate-800/50">
                    Just now • Target: All Users (1 document)
                  </div>
                </div>
              </div>
            </div>

            <div className="flex gap-3 justify-end pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setGlobalNotifModalOpen(false)}
                disabled={sendingNotif}
                className="px-4 py-2 bg-slate-800 text-slate-300 rounded-xl hover:bg-slate-700 font-semibold text-sm transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSendGlobalNotification}
                disabled={sendingNotif || !globalNotifMessage.trim()}
                className="px-5 py-2 bg-gradient-to-r from-purple-600 to-emerald-600 hover:from-purple-500 hover:to-emerald-500 text-white rounded-xl font-bold text-sm flex items-center gap-2 transition-all shadow-lg shadow-purple-900/30 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {sendingNotif ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Sending...
                  </>
                ) : (
                  <>
                    <Send className="w-4 h-4" />
                    Send to All Users
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: CENTRAL API KEYS */}
      {activeTab === 'keys' && (
        <div className="space-y-6 animate-in fade-in duration-200">
          {/* KPI Summary Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 shadow-xl relative overflow-hidden">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider">Total Database Keys</p>
                  <p className="text-2xl font-bold text-white mt-1">{centralKeys.length}</p>
                </div>
                <div className="w-12 h-12 rounded-xl bg-purple-500/10 border border-purple-500/20 flex items-center justify-center text-purple-400">
                  <Key className="w-6 h-6" />
                </div>
              </div>
              <p className="text-[11px] text-slate-500 mt-3">All API keys stored in server database</p>
            </div>

            <div className="bg-slate-900/80 border border-emerald-500/20 rounded-2xl p-5 shadow-xl relative overflow-hidden">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs font-semibold text-emerald-400 uppercase tracking-wider">Active Pool Capacity</p>
                  <p className="text-2xl font-bold text-emerald-300 mt-1">
                    {centralKeys.filter(k => k.enabled && !k.isDead && k.status !== 'dead').length}
                  </p>
                </div>
                <div className="w-12 h-12 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400">
                  <CheckCircle2 className="w-6 h-6" />
                </div>
              </div>
              <p className="text-[11px] text-slate-500 mt-3">Active keys for multi-node load balancing</p>
            </div>

            <div className="bg-slate-900/80 border border-rose-500/20 rounded-2xl p-5 shadow-xl relative overflow-hidden">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs font-semibold text-rose-400 uppercase tracking-wider">Dead (Deactivated)</p>
                  <p className="text-2xl font-bold text-rose-400 mt-1">
                    {centralKeys.filter(k => k.isDead || k.status === 'dead').length}
                  </p>
                </div>
                <div className="w-12 h-12 rounded-xl bg-rose-500/10 border border-rose-500/20 flex items-center justify-center text-rose-400">
                  <Flame className="w-6 h-6" />
                </div>
              </div>
              <p className="text-[11px] text-slate-500 mt-3">Retained in storage to prevent re-addition on login</p>
            </div>

            <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 shadow-xl relative overflow-hidden">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider">Disabled / Paused</p>
                  <p className="text-2xl font-bold text-slate-300 mt-1">
                    {centralKeys.filter(k => !k.enabled && !k.isDead && k.status !== 'dead').length}
                  </p>
                </div>
                <div className="w-12 h-12 rounded-xl bg-slate-800/60 border border-slate-700/50 flex items-center justify-center text-slate-400">
                  <AlertTriangle className="w-6 h-6" />
                </div>
              </div>
              <p className="text-[11px] text-slate-500 mt-3">Manually paused keys excluded from dispatch</p>
            </div>
          </div>

          {/* Best Central API Keys Performance Leaderboard */}
          {centralKeys.length > 0 && (
            <div className="bg-slate-900/85 border border-emerald-500/25 rounded-2xl p-5 shadow-xl space-y-4">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400">
                      <Trophy className="w-4 h-4" />
                    </div>
                    <h3 className="text-base font-bold text-white">Best Central API Keys — Priority Ranking</h3>
                    <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                      Top 20 First
                    </span>
                  </div>
                  <p className="text-xs text-slate-400">
                    Highest-scoring active keys are dispatched to users first (initial 20 keys, immediate replacement pulled whenever a key fails, max 20 active, 2-fail auto-exclude).
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {bestCentralKeys.length > 6 && (
                    <button
                      type="button"
                      onClick={() => setShowAllTopKeys(prev => !prev)}
                      className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-xl text-xs font-semibold transition-colors cursor-pointer"
                    >
                      {showAllTopKeys ? 'Show Top 6' : `View Top ${Math.min(20, bestCentralKeys.length)}`}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleResetCentralKeyStats}
                    disabled={isResettingKeyStats || loadingKeys}
                    className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-amber-300 border border-amber-500/30 rounded-xl text-xs font-semibold transition-colors disabled:opacity-50 cursor-pointer"
                    title="Reset all central key performance scores and latency stats"
                  >
                    {isResettingKeyStats ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
                    <span>Reset Stats</span>
                  </button>
                </div>
              </div>

              {(() => {
                const top20 = bestCentralKeys.slice(0, 20);
                const testedKeys = bestCentralKeys.filter(k => (k.stats?.totalAttempts ?? 0) > 0);
                const totalSuccesses = centralKeys.reduce((sum, k) => sum + (k.stats?.successCount ?? 0), 0);
                const totalFails = centralKeys.reduce((sum, k) => sum + (k.stats?.failCount ?? 0), 0);
                const avgTopScore = top20.length > 0
                  ? Math.round(top20.reduce((sum, k) => sum + (k.stats?.score ?? 70), 0) / top20.length)
                  : 0;
                const fastestLatency = testedKeys.reduce((min, k) => {
                  const lat = k.stats?.avgLatencyMs ?? 0;
                  return lat > 0 && (min === 0 || lat < min) ? lat : min;
                }, 0);

                return (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div className="p-3 bg-slate-950/80 border border-slate-800 rounded-xl">
                      <span className="text-[10px] uppercase tracking-wider text-slate-500 block">Top 20 Avg Score</span>
                      <span className="text-lg font-bold text-emerald-400 font-mono">{avgTopScore}/100</span>
                    </div>
                    <div className="p-3 bg-slate-950/80 border border-slate-800 rounded-xl">
                      <span className="text-[10px] uppercase tracking-wider text-slate-500 block">Telemetry Coverage</span>
                      <span className="text-lg font-bold text-purple-300 font-mono">{testedKeys.length} / {bestCentralKeys.length} Tested</span>
                    </div>
                    <div className="p-3 bg-slate-950/80 border border-slate-800 rounded-xl">
                      <span className="text-[10px] uppercase tracking-wider text-slate-500 block">Pool Success / Fail</span>
                      <span className="text-lg font-bold text-slate-100 font-mono">
                        <span className="text-emerald-400">{totalSuccesses}</span>
                        <span className="text-slate-600 mx-1">/</span>
                        <span className="text-rose-400">{totalFails}</span>
                      </span>
                    </div>
                    <div className="p-3 bg-slate-950/80 border border-slate-800 rounded-xl">
                      <span className="text-[10px] uppercase tracking-wider text-slate-500 block">Fastest Avg Node</span>
                      <span className="text-lg font-bold text-amber-300 font-mono">
                        {fastestLatency > 0 ? `${(fastestLatency / 1000).toFixed(2)}s` : 'Pending runs'}
                      </span>
                    </div>
                  </div>
                );
              })()}

              {bestCentralKeys.length === 0 ? (
                <div className="p-4 bg-slate-950/70 border border-slate-800 rounded-xl text-xs text-slate-400 text-center">
                  No active central keys available for ranking.
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                  {bestCentralKeys.slice(0, showAllTopKeys ? 20 : 6).map((key, rankIdx) => {
                    const st = key.stats;
                    const score = st?.score ?? 70;
                    const succ = st?.successCount ?? 0;
                    const fail = st?.failCount ?? 0;
                    const total = succ + fail;
                    const rate = total > 0 ? Math.round((succ / total) * 100) : null;
                    const latencyMs = st?.avgLatencyMs ?? 0;
                    const streak = st?.consecutiveFailures ?? 0;
                    const scoreColor =
                      score >= 80 ? 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10'
                        : score >= 60 ? 'text-amber-300 border-amber-500/30 bg-amber-500/10'
                        : 'text-rose-400 border-rose-500/30 bg-rose-500/10';

                    return (
                      <div key={key.id} className="p-3.5 bg-slate-950/80 border border-slate-800/90 hover:border-purple-500/40 rounded-xl flex flex-col justify-between gap-2.5 transition-colors">
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <span className={`w-7 h-7 rounded-lg flex items-center justify-center text-xs font-extrabold shrink-0 border ${
                              rankIdx === 0 ? 'bg-amber-500/20 text-amber-300 border-amber-500/40' :
                              rankIdx === 1 ? 'bg-slate-300/15 text-slate-200 border-slate-400/30' :
                              rankIdx === 2 ? 'bg-orange-500/15 text-orange-300 border-orange-500/30' :
                              'bg-purple-500/10 text-purple-300 border-purple-500/20'
                            }`}>
                              #{rankIdx + 1}
                            </span>
                            <div className="min-w-0">
                              <p className="text-xs font-bold text-slate-100 truncate">{key.label || 'Central Node'}</p>
                              <p className="text-[10px] font-mono text-slate-500 truncate">{key.maskedKey || key.id}</p>
                            </div>
                          </div>
                          <span className={`px-2 py-0.5 rounded-lg text-[11px] font-extrabold font-mono border shrink-0 ${scoreColor}`}>
                            {score} pts
                          </span>
                        </div>

                        <div className="w-full h-1.5 bg-slate-900 rounded-full overflow-hidden border border-slate-800">
                          <div
                            className={`h-full rounded-full transition-all ${
                              score >= 80 ? 'bg-emerald-500' : score >= 60 ? 'bg-amber-400' : 'bg-rose-500'
                            }`}
                            style={{ width: `${Math.min(100, Math.max(4, score))}%` }}
                          />
                        </div>

                        <div className="flex items-center justify-between text-[11px] text-slate-400 font-mono">
                          <span>
                            <strong className="text-emerald-400">{succ}</strong> OK / <strong className="text-rose-400">{fail}</strong> Fail
                            {rate !== null ? ` (${rate}%)` : ' (New)'}
                          </span>
                          <span className="flex items-center gap-1 text-slate-300">
                            <Activity className="w-3 h-3 text-purple-400" />
                            {latencyMs > 0 ? `${(latencyMs / 1000).toFixed(2)}s` : '—'}
                            {streak > 0 && (
                              <span className="ml-1 text-[10px] text-rose-400 font-bold">({streak}/2 err)</span>
                            )}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-6">
            {/* System Diagnostic Information Banner */}
            <div className="p-4 bg-slate-950/90 border border-purple-500/20 rounded-xl space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-purple-400" />
                  <span className="text-xs font-bold text-slate-200 tracking-wider uppercase font-mono">
                    Authoritative Central Registry Diagnostics
                  </span>
                </div>
                <span className="text-[10px] font-mono font-bold bg-emerald-500/10 text-emerald-400 px-2.5 py-0.5 rounded-full border border-emerald-500/20">
                  DEV & PROD Synced
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                <div className="p-2.5 bg-slate-900/80 rounded-lg border border-slate-800">
                  <span className="text-[10px] text-slate-500 block">Firestore Project</span>
                  <span className="font-mono font-semibold text-purple-300">parallel-text-2026</span>
                </div>
                <div className="p-2.5 bg-slate-900/80 rounded-lg border border-slate-800">
                  <span className="text-[10px] text-slate-500 block">Database ID</span>
                  <span className="font-mono font-semibold text-slate-300">(default)</span>
                </div>
                <div className="p-2.5 bg-slate-900/80 rounded-lg border border-slate-800">
                  <span className="text-[10px] text-slate-500 block">Document Path</span>
                  <span className="font-mono font-semibold text-amber-300">central_keys/APIkeys</span>
                </div>
                <div className="p-2.5 bg-slate-900/80 rounded-lg border border-slate-800">
                  <span className="text-[10px] text-slate-500 block">Live Pool Count</span>
                  <span className="font-mono font-semibold text-emerald-400">{centralKeys.length} Keys Synced</span>
                </div>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
              <div>
                <h3 className="text-xl font-bold text-white flex items-center gap-2">
                  <Key className="w-5 h-5 text-purple-400" />
                  Central API Keys Database
                </h3>
                <p className="text-sm text-slate-400 mt-1">
                  Crowdsourced & system API keys stored in server database for multi-node generation.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3 w-full sm:w-auto">
                <button
                  type="button"
                  onClick={() => setShowAddKeyForm(prev => !prev)}
                  className="flex items-center justify-center gap-2 px-4 py-2 bg-purple-600 hover:bg-purple-500 text-white rounded-xl text-sm font-semibold transition-all shadow-lg shadow-purple-600/20 active:scale-95 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>{showAddKeyForm ? 'Cancel' : 'Add API Key'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowDeadApiModal(true)}
                  disabled={loadingKeys || centralKeys.length === 0}
                  className="flex items-center justify-center gap-2 px-4 py-2 bg-gradient-to-r from-rose-500/20 via-red-500/20 to-orange-500/20 hover:from-rose-500/30 hover:via-red-500/30 hover:to-orange-500/30 text-rose-300 border border-rose-500/40 rounded-xl text-sm font-bold transition-all shadow-lg shadow-rose-950/40 active:scale-95 disabled:opacity-50 cursor-pointer"
                  title="Scan all Central API keys sequentially from first to last using Gemini verification. Deactivates keys failing 3 attempts."
                >
                  <Flame className="w-4 h-4 text-rose-400" />
                  <span>Dead API Cleaner</span>
                </button>

                <button
                  type="button"
                  onClick={handleDeduplicate}
                  disabled={isDeduplicating || loadingKeys || centralKeys.length === 0}
                  className="flex items-center justify-center gap-2 px-4 py-2 bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/30 rounded-xl text-sm font-semibold transition-all disabled:opacity-50 cursor-pointer"
                  title="Remove duplicate API keys by comparing actual key values"
                >
                  {isDeduplicating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4 text-amber-400" />}
                  <span>Deduplicate</span>
                </button>

                <button 
                  onClick={() => fetchCentralKeys(true)}
                  disabled={loadingKeys || isDeduplicating || isImportingCSV}
                  className="flex items-center justify-center gap-2 px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-sm font-semibold transition-colors border border-slate-700 disabled:opacity-50 cursor-pointer"
                >
                  {loadingKeys ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4 text-purple-400" />}
                  <span>Refresh</span>
                </button>

                {/* Hidden File Input for CSV Import */}
                <input
                  type="file"
                  ref={csvFileInputRef}
                  onChange={handleImportCSVFile}
                  accept=".csv,text/csv"
                  className="hidden"
                />

                <button
                  type="button"
                  onClick={() => csvFileInputRef.current?.click()}
                  disabled={isImportingCSV || loadingKeys}
                  className="flex items-center justify-center gap-2 px-4 py-2 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 rounded-xl text-sm font-semibold transition-all disabled:opacity-50 cursor-pointer"
                  title="Import API keys from CSV (format: api label,api key,contributor name,contributor gmail,added on,status)"
                >
                  {isImportingCSV ? <Loader2 className="w-4 h-4 animate-spin text-emerald-400" /> : <Upload className="w-4 h-4 text-emerald-400" />}
                  <span>{isImportingCSV ? 'Importing...' : 'Import CSV'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleExportCSV}
                  disabled={centralKeys.length === 0}
                  className="flex items-center justify-center gap-2 px-4 py-2 bg-blue-500/10 hover:bg-blue-500/20 text-blue-300 border border-blue-500/30 rounded-xl text-sm font-semibold transition-all disabled:opacity-50 cursor-pointer"
                  title="Export real decrypted keys to CSV"
                >
                  <Download className="w-4 h-4 text-blue-400" />
                  <span>Export CSV</span>
                </button>

                <button
                  type="button"
                  onClick={handleReveal}
                  disabled={centralKeys.length === 0}
                  className="flex items-center justify-center gap-2 px-4 py-2 bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 rounded-xl text-sm font-semibold transition-all disabled:opacity-50 cursor-pointer"
                  title="Reveal decrypted API keys temporarily"
                >
                  <Eye className="w-4 h-4 text-indigo-400" />
                  <span>Reveal Keys</span>
                </button>

                <button
                  type="button"
                  onClick={handleClearAll}
                  disabled={centralKeys.length === 0 || isClearingAll}
                  className="flex items-center justify-center gap-2 px-4 py-2 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/30 rounded-xl text-sm font-semibold transition-all disabled:opacity-50 cursor-pointer ml-auto"
                  title="Permanently delete all central keys from the server"
                >
                  {isClearingAll ? <Loader2 className="w-4 h-4 animate-spin text-rose-400" /> : <Trash2 className="w-4 h-4 text-rose-400" />}
                  <span>{isClearingAll ? 'Clearing...' : 'Clear All'}</span>
                </button>
              </div>
            </div>

            {dedupResult && (
              <div className="p-3 bg-amber-500/10 border border-amber-500/20 rounded-xl text-xs text-amber-200 flex items-center gap-2 animate-in fade-in">
                <Info className="w-4 h-4 text-amber-400 shrink-0" />
                <span>{dedupResult}</span>
              </div>
            )}

            {importResult && (
              <div className="p-3 bg-emerald-500/10 border border-emerald-500/20 rounded-xl text-xs text-emerald-200 flex items-center gap-2 animate-in fade-in">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>{importResult}</span>
              </div>
            )}

            {/* Manual Add Key Form */}
            {showAddKeyForm && (
              <form onSubmit={handleAddCentralKey} className="p-5 bg-slate-950/70 border border-purple-500/30 rounded-2xl space-y-4 animate-in fade-in zoom-in-95 duration-150">
                <div className="flex items-center justify-between">
                  <h4 className="text-sm font-bold text-white flex items-center gap-2">
                    <Plus className="w-4 h-4 text-purple-400" />
                    Add New Key to Central Database
                  </h4>
                  <span className="text-[11px] text-slate-400">Encrypted with AES-256-GCM on server</span>
                </div>

                {addKeyError && (
                  <div className="p-3 bg-rose-500/10 border border-rose-500/20 rounded-xl text-xs text-rose-300 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400" />
                    <span>{addKeyError}</span>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold text-slate-300">Key Label / Owner (Optional)</label>
                    <input
                      type="text"
                      placeholder="e.g., Primary Admin Node or User Batch"
                      value={newKeyLabel}
                      onChange={(e) => setNewKeyLabel(e.target.value)}
                      className="w-full px-3.5 py-2 bg-slate-900 border border-slate-800 rounded-xl text-sm text-slate-200 outline-none focus:border-purple-500 transition-colors"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold text-slate-300">Gemini API Key (AIzaSy...)</label>
                    <input
                      type="password"
                      placeholder="AIzaSy..."
                      value={newKeyValue}
                      onChange={(e) => setNewKeyValue(e.target.value)}
                      required
                      className="w-full px-3.5 py-2 bg-slate-900 border border-slate-800 rounded-xl text-sm font-mono text-slate-200 outline-none focus:border-purple-500 transition-colors"
                    />
                  </div>
                </div>

                <div className="flex justify-end gap-2.5 pt-2">
                  <button
                    type="button"
                    onClick={() => setShowAddKeyForm(false)}
                    className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-semibold transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isAddingKey || !newKeyValue.trim()}
                    className="px-5 py-2 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded-xl text-xs font-bold transition-all shadow-lg shadow-purple-600/20 flex items-center gap-2"
                  >
                    {isAddingKey ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                    <span>Save Key to Database</span>
                  </button>
                </div>
              </form>
            )}

            {/* Central API Filter Tabs, Batch Privileges, and Search */}
            <div className="space-y-4">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 bg-slate-950/60 p-3 rounded-2xl border border-slate-800/80">
                {/* Status Filter Tabs */}
                <div className="flex items-center gap-1.5 overflow-x-auto">
                  <button
                    type="button"
                    onClick={() => setKeyStatusFilter('all')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer ${
                      keyStatusFilter === 'all'
                        ? 'bg-purple-600 text-white shadow-md shadow-purple-600/20'
                        : 'bg-slate-900 text-slate-400 hover:bg-slate-800 hover:text-slate-200 border border-slate-800'
                    }`}
                  >
                    All ({centralKeys.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setKeyStatusFilter('active')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer ${
                      keyStatusFilter === 'active'
                        ? 'bg-emerald-600 text-white shadow-md shadow-emerald-600/20'
                        : 'bg-slate-900 text-emerald-400 hover:bg-slate-800 border border-slate-800'
                    }`}
                  >
                    Active ({centralKeys.filter(k => k.enabled && !k.isDead && k.status !== 'dead').length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setKeyStatusFilter('disabled')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer ${
                      keyStatusFilter === 'disabled'
                        ? 'bg-slate-700 text-white shadow-md shadow-slate-700/20'
                        : 'bg-slate-900 text-slate-400 hover:bg-slate-800 border border-slate-800'
                    }`}
                  >
                    Disabled ({centralKeys.filter(k => !k.enabled && !k.isDead && k.status !== 'dead').length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setKeyStatusFilter('dead')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer ${
                      keyStatusFilter === 'dead'
                        ? 'bg-rose-600 text-white shadow-md shadow-rose-600/20'
                        : 'bg-slate-900 text-rose-400 hover:bg-slate-800 border border-slate-800'
                    }`}
                  >
                    Dead ({centralKeys.filter(k => k.isDead || k.status === 'dead').length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setKeySortBestFirst(prev => !prev)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all flex items-center gap-1 cursor-pointer ${
                      keySortBestFirst
                        ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                        : 'bg-slate-900 text-slate-400 hover:bg-slate-800 border border-slate-800'
                    }`}
                    title="Sort keys by Best Performance Score first (same order loaded for users)"
                  >
                    <Trophy className="w-3 h-3" />
                    <span>Best Ranked</span>
                  </button>
                </div>

                {/* Admin Quick Batch Privileges & Search */}
                <div className="flex flex-wrap items-center gap-2.5">
                  {selectedKeyIds.length > 0 ? (
                    <div className="flex items-center gap-2 bg-slate-900 p-1 rounded-xl border border-purple-500/30">
                      <span className="text-[11px] font-semibold text-purple-300 px-2">
                        {selectedKeyIds.length} Selected
                      </span>
                      <button
                        type="button"
                        onClick={() => handleBatchToggleStatus(true)}
                        className="px-2.5 py-1 bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/40 rounded-lg text-xs font-bold transition-all flex items-center gap-1 cursor-pointer"
                        title="Enable selected keys"
                      >
                        <Power className="w-3 h-3 text-emerald-400" />
                        <span>Enable Selected</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleBatchToggleStatus(false)}
                        className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 rounded-lg text-xs font-bold transition-all flex items-center gap-1 cursor-pointer"
                        title="Disable selected keys"
                      >
                        <Power className="w-3 h-3 text-slate-400" />
                        <span>Disable Selected</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedKeyIds([])}
                        className="px-2 py-1 text-slate-500 hover:text-slate-300 text-xs"
                      >
                        Clear
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleBatchToggleStatus(true)}
                        disabled={centralKeys.length === 0 || loadingKeys}
                        className="px-3 py-1.5 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 rounded-xl text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                        title="Admin Privilege: Enable all central API keys for generation"
                      >
                        <Power className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Enable All</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleBatchToggleStatus(false)}
                        disabled={centralKeys.length === 0 || loadingKeys}
                        className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 rounded-xl text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                        title="Admin Privilege: Disable all central API keys from rotation"
                      >
                        <Power className="w-3.5 h-3.5 text-slate-400" />
                        <span>Disable All</span>
                      </button>
                    </div>
                  )}

                  <div className="flex items-center gap-2 bg-slate-900 px-3 py-1.5 rounded-xl border border-slate-800 w-full sm:w-64">
                    <Search className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                    <input 
                      type="text" 
                      placeholder="Search label, masked ID, owner..." 
                      value={keySearchTerm}
                      onChange={(e) => setKeySearchTerm(e.target.value)}
                      className="bg-transparent border-none outline-none text-slate-200 w-full text-xs placeholder:text-slate-500"
                    />
                    {keySearchTerm && (
                      <button
                        type="button"
                        onClick={() => setKeySearchTerm('')}
                        className="text-xs text-slate-400 hover:text-slate-200"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {centralKeys.length === 0 && !loadingKeys ? (
                <div className="text-center py-12 bg-slate-950/50 rounded-xl border border-slate-800 border-dashed space-y-2">
                  <Key className="w-8 h-8 text-slate-600 mx-auto mb-2" />
                  <p className="text-slate-300 font-semibold text-sm">No Central API Keys in Database</p>
                  <p className="text-xs text-slate-500 max-w-md mx-auto">
                    Keys are automatically contributed when users add or import keys locally, or you can add keys directly using the button above.
                  </p>
                </div>
              ) : (
                <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-slate-900/80 text-slate-400 text-xs uppercase tracking-wider">
                        <th className="p-4 w-10">
                          <input
                            type="checkbox"
                            checked={
                              centralKeys.length > 0 &&
                              selectedKeyIds.length === centralKeys.length
                            }
                            onChange={(e) => {
                              if (e.target.checked) {
                                setSelectedKeyIds(centralKeys.map(k => k.id));
                              } else {
                                setSelectedKeyIds([]);
                              }
                            }}
                            className="rounded border-slate-700 bg-slate-900 text-purple-600 focus:ring-0 cursor-pointer"
                            title="Select all keys"
                          />
                        </th>
                        <th className="p-4 font-semibold">Label / Origin</th>
                        <th className="p-4 font-semibold">Masked API Key</th>
                        <th className="p-4 font-semibold">Contributor</th>
                        <th className="p-4 font-semibold">Best Score & Stats</th>
                        <th className="p-4 font-semibold">Added On</th>
                        <th className="p-4 font-semibold">Admin Status & Switch</th>
                        <th className="p-4 font-semibold text-right">Privilege Actions</th>
                      </tr>
                    </thead>
                    <tbody className="text-sm text-slate-300 divide-y divide-slate-800/50">
                      {centralKeys
                        .filter(k => {
                          // Apply Status Filter
                          if (keyStatusFilter === 'active') {
                            if (!k.enabled || k.isDead || k.status === 'dead') return false;
                          } else if (keyStatusFilter === 'disabled') {
                            if (k.enabled || k.isDead || k.status === 'dead') return false;
                          } else if (keyStatusFilter === 'dead') {
                            if (!k.isDead && k.status !== 'dead') return false;
                          }

                          // Apply Search Filter
                          if (!keySearchTerm) return true;
                          const q = keySearchTerm.toLowerCase();
                          return (
                            (k.label && k.label.toLowerCase().includes(q)) ||
                            (k.maskedKey && k.maskedKey.toLowerCase().includes(q)) ||
                            (k.contributorEmail && k.contributorEmail.toLowerCase().includes(q)) ||
                            (k.contributorName && k.contributorName.toLowerCase().includes(q)) ||
                            (k.contributedBy && k.contributedBy.toLowerCase().includes(q)) ||
                            k.id.toLowerCase().includes(q)
                          );
                        })
                        .sort((a, b) => {
                          if (!keySortBestFirst) return 0;
                          const aDead = !a.enabled || a.isDead || a.status === 'dead' ? 1 : 0;
                          const bDead = !b.enabled || b.isDead || b.status === 'dead' ? 1 : 0;
                          if (aDead !== bDead) return aDead - bDead;
                          const aScore = a.stats?.score ?? 70;
                          const bScore = b.stats?.score ?? 70;
                          if (bScore !== aScore) return bScore - aScore;
                          return (b.stats?.successCount ?? 0) - (a.stats?.successCount ?? 0);
                        })
                        .map((key, idx) => {
                          const isKeyEnabled = Boolean(key.enabled && !key.isDead && key.status !== 'dead');
                          const isKeyDead = Boolean(key.isDead || key.status === 'dead');
                          const isToggling = togglingKeyId === key.id;
                          const isSelected = selectedKeyIds.includes(key.id);

                          return (
                            <tr key={key.id} className={`hover:bg-slate-800/20 transition-colors group ${isSelected ? 'bg-purple-950/20' : ''}`}>
                              <td className="p-4">
                                <input
                                  type="checkbox"
                                  checked={isSelected}
                                  onChange={(e) => {
                                    if (e.target.checked) {
                                      setSelectedKeyIds(prev => [...prev, key.id]);
                                    } else {
                                      setSelectedKeyIds(prev => prev.filter(id => id !== key.id));
                                    }
                                  }}
                                  className="rounded border-slate-700 bg-slate-900 text-purple-600 focus:ring-0 cursor-pointer"
                                />
                              </td>

                              <td className="p-4 font-medium text-slate-200">
                                <div className="flex items-center gap-2">
                                  <div className="w-7 h-7 rounded-lg bg-purple-500/10 border border-purple-500/20 flex items-center justify-center text-purple-400 text-xs font-bold shrink-0">
                                    #{idx + 1}
                                  </div>
                                  <div className="min-w-0">
                                    <span className="truncate block font-semibold text-slate-100">{key.label || 'User Contributed Key'}</span>
                                    <span className="text-[10px] text-slate-500 font-mono">ID: {key.id.slice(0, 8)}...</span>
                                  </div>
                                </div>
                              </td>

                              <td className="p-4">
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-xs text-slate-300 bg-slate-900 px-2 py-1 rounded-lg border border-slate-800 break-all max-w-[200px]">
                                    {revealedKeys[key.id] || key.maskedKey || '••••••••'}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => copyKeyIdentifier(key.id, revealedKeys[key.id] || key.maskedKey || key.id)}
                                    className="p-1 hover:bg-slate-800 text-slate-500 hover:text-slate-300 rounded transition-colors cursor-pointer"
                                    title="Copy Key Identifier"
                                  >
                                    {copiedKeyId === key.id ? (
                                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                                    ) : (
                                      <Copy className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                </div>
                              </td>

                              <td className="p-4 text-xs text-slate-300">
                                <div className="flex flex-col gap-0.5">
                                  <span className="font-semibold text-purple-300 inline-flex items-center gap-1.5">
                                    <User className="w-3 h-3 text-purple-400 shrink-0" />
                                    <span className="truncate max-w-[170px]">
                                      {(() => {
                                        const email = key.contributorEmail || '';
                                        if (key.contributorName && key.contributorName !== key.label && key.contributorName !== 'central' && key.contributorName !== 'anonymous') {
                                          return key.contributorName;
                                        }
                                        if (key.contributedBy && key.contributedBy !== key.label && key.contributedBy !== 'central' && key.contributedBy !== 'anonymous') {
                                          return key.contributedBy;
                                        }
                                        if (email) {
                                          return email.split('@')[0];
                                        }
                                        return 'Community Contributor';
                                      })()}
                                    </span>
                                  </span>
                                  {key.contributorEmail && (
                                    <span className="text-[10px] text-slate-500 font-mono truncate max-w-[170px]">
                                      {key.contributorEmail}
                                    </span>
                                  )}
                                </div>
                              </td>

                              <td className="p-4">
                                {(() => {
                                  const st = key.stats;
                                  const score = st?.score ?? 70;
                                  const succ = st?.successCount ?? 0;
                                  const fail = st?.failCount ?? 0;
                                  const lat = st?.avgLatencyMs ?? 0;
                                  return (
                                    <div className="flex flex-col gap-1">
                                      <div className="flex items-center gap-1.5">
                                        <span className={`px-2 py-0.5 text-[11px] font-bold font-mono rounded-md border ${
                                          score >= 80
                                            ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                                            : score >= 60
                                              ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                              : 'bg-rose-500/15 text-rose-400 border-rose-500/30'
                                        }`}>
                                          {score} pts
                                        </span>
                                        {lat > 0 && (
                                          <span className="text-[10px] font-mono text-slate-400">
                                            {(lat / 1000).toFixed(1)}s
                                          </span>
                                        )}
                                      </div>
                                      <span className="text-[10px] font-mono text-slate-400">
                                        <span className="text-emerald-400">{succ} ok</span> / <span className="text-rose-400">{fail} fail</span>
                                      </span>
                                    </div>
                                  );
                                })()}
                              </td>

                              <td className="p-4 text-xs text-slate-400">
                                {key.createdAt ? new Date(key.createdAt).toLocaleString() : 'N/A'}
                              </td>

                              {/* Admin Status & Switch Column */}
                              <td className="p-4">
                                <div className="flex items-center gap-3">
                                  {/* Interactive iOS Switch */}
                                  <button
                                    type="button"
                                    onClick={() => toggleKeyStatus(key.id, key.enabled, key.status)}
                                    disabled={isToggling}
                                    className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                                      isKeyEnabled 
                                        ? 'bg-emerald-500 shadow-sm shadow-emerald-500/40' 
                                        : isKeyDead 
                                          ? 'bg-rose-950/80 border-rose-600/40' 
                                          : 'bg-slate-800'
                                    }`}
                                    title={isKeyEnabled ? "Click to Disable API Key" : isKeyDead ? "Dead Key. Click to Force Re-enable." : "Click to Enable API Key"}
                                  >
                                    <span
                                      className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                                        isKeyEnabled ? 'translate-x-5' : 'translate-x-0'
                                      }`}
                                    />
                                  </button>

                                  {/* Status Label Badge */}
                                  <div>
                                    {isKeyDead ? (
                                      <div className="flex flex-col">
                                        <span className="px-2 py-0.5 text-[10px] font-bold rounded-full uppercase bg-rose-500/20 text-rose-300 border border-rose-500/40 inline-flex items-center gap-1">
                                          <AlertTriangle className="w-2.5 h-2.5 text-rose-400" />
                                          Dead (Deactivated)
                                        </span>
                                        {key.deadReason && (
                                          <span className="text-[9px] text-rose-400/80 truncate max-w-[140px] mt-0.5" title={key.deadReason}>
                                            {key.deadReason}
                                          </span>
                                        )}
                                      </div>
                                    ) : isKeyEnabled ? (
                                      <span className="px-2 py-0.5 text-[10px] font-bold rounded-full uppercase bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 inline-flex items-center gap-1">
                                        <CheckCircle className="w-2.5 h-2.5 text-emerald-400" />
                                        Active / Enabled
                                      </span>
                                    ) : (
                                      <span className="px-2 py-0.5 text-[10px] font-bold rounded-full uppercase bg-slate-800 text-slate-400 border border-slate-700">
                                        Disabled
                                      </span>
                                    )}
                                  </div>
                                </div>
                              </td>

                              {/* Action Buttons Column */}
                              <td className="p-4 text-right">
                                <div className="flex items-center justify-end gap-1.5">
                                  {/* Admin Enable / Disable Privilege Quick Button */}
                                  <button
                                    type="button"
                                    onClick={() => toggleKeyStatus(key.id, key.enabled, key.status)}
                                    disabled={isToggling}
                                    className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer ${
                                      isKeyEnabled
                                        ? 'bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/30'
                                        : 'bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                                    }`}
                                    title={isKeyEnabled ? "Admin Action: Disable API Key" : "Admin Action: Enable API Key"}
                                  >
                                    <Power className={`w-3.5 h-3.5 ${isKeyEnabled ? 'text-amber-400' : 'text-emerald-400'}`} />
                                    <span>{isKeyEnabled ? 'Disable' : 'Enable'}</span>
                                  </button>

                                  {/* Delete Button */}
                                  <button
                                    onClick={() => deleteKey(key.id)}
                                    className="p-1.5 text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 rounded-lg transition-colors cursor-pointer"
                                    title="Delete Key from Central Pool"
                                  >
                                    <Trash2 className="w-4 h-4" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: PAYMENTS & SUBSCRIPTIONS */}
        {activeTab === 'payments' && (
          <div className="space-y-6">
            {/* KPI Metrics */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 shadow-lg">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">মোট আবেদন (Total Requests)</span>
                  <div className="w-8 h-8 rounded-lg bg-purple-500/10 flex items-center justify-center text-purple-400">
                    <CreditCard className="w-4 h-4" />
                  </div>
                </div>
                <div className="text-2xl font-bold text-white mt-2">{payments.length}</div>
                <div className="text-xs text-slate-500 mt-1">সর্বমোট পেমেন্ট সাবমিশন</div>
              </div>

              <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 shadow-lg">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">অপেক্ষমাণ (Pending)</span>
                  <div className="w-8 h-8 rounded-lg bg-amber-500/10 flex items-center justify-center text-amber-400">
                    <Clock className="w-4 h-4" />
                  </div>
                </div>
                <div className="text-2xl font-bold text-amber-400 mt-2">
                  {payments.filter(p => p.status === 'pending').length}
                </div>
                <div className="text-xs text-slate-500 mt-1">যাচাই ও অনুমোদনের অপেক্ষায়</div>
              </div>

              <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 shadow-lg">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">অনুমোদিত (Active Unlimited)</span>
                  <div className="w-8 h-8 rounded-lg bg-emerald-500/10 flex items-center justify-center text-emerald-400">
                    <ShieldCheck className="w-4 h-4" />
                  </div>
                </div>
                <div className="text-2xl font-bold text-emerald-400 mt-2">
                  {payments.filter(p => p.status === 'approved').length}
                </div>
                <div className="text-xs text-slate-500 mt-1">১ মাস আনলিমিটেড মেম্বারশিপ</div>
              </div>

              <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 shadow-lg">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">মোট রাজস্ব (Total Revenue)</span>
                  <div className="w-8 h-8 rounded-lg bg-teal-500/10 flex items-center justify-center text-teal-400">
                    <Sparkles className="w-4 h-4" />
                  </div>
                </div>
                <div className="text-2xl font-bold text-teal-400 mt-2">
                  ৳{(payments.filter(p => p.status === 'approved').reduce((acc, p) => acc + (p.amount || SUBSCRIPTION_PRICE_BDT), 0)).toLocaleString()}
                </div>
                <div className="text-xs text-slate-500 mt-1">৳২০০/মাস সাবস্ক্রিপশন ফি</div>
              </div>
            </div>

            {/* Management Table Container */}
            <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-6">
              {/* Header & Filter Controls */}
              <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 pb-4 border-b border-slate-800">
                <div className="flex items-center gap-2 flex-wrap">
                  {[
                    { id: 'all', label: `সব পেমেন্ট (${payments.length})` },
                    { id: 'pending', label: `অপেক্ষমাণ (${payments.filter(p => p.status === 'pending').length})` },
                    { id: 'approved', label: `অনুমোদিত (${payments.filter(p => p.status === 'approved').length})` },
                    { id: 'rejected', label: `বাতিল (${payments.filter(p => p.status === 'rejected').length})` },
                  ].map(f => (
                    <button
                      key={f.id}
                      onClick={() => setPaymentFilter(f.id as any)}
                      className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all ${
                        paymentFilter === f.id
                          ? 'bg-purple-600 text-white shadow-md shadow-purple-900/30'
                          : 'bg-slate-950 border border-slate-800 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-3 w-full sm:w-auto">
                  <div className="relative flex-1 sm:w-64">
                    <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      placeholder="TrxID, ইমেইল বা নাম দিয়ে খুঁজুন..."
                      value={paymentSearch}
                      onChange={e => setPaymentSearch(e.target.value)}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-9 pr-3 py-1.5 text-xs text-white placeholder-slate-500 outline-none focus:border-purple-500"
                    />
                  </div>

                  <button
                    onClick={fetchPayments}
                    disabled={loadingPayments}
                    className="flex items-center gap-2 px-3.5 py-2 bg-slate-950 hover:bg-slate-800 border border-slate-800 rounded-xl text-xs font-bold text-slate-300 transition-colors disabled:opacity-50 shrink-0"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 text-purple-400 ${loadingPayments ? 'animate-spin' : ''}`} />
                    <span>Refresh</span>
                  </button>
                </div>
              </div>

              {/* Payments List Table */}
              {loadingPayments ? (
                <div className="py-16 text-center text-slate-500 flex flex-col items-center justify-center gap-3">
                  <Loader2 className="w-6 h-6 text-purple-400 animate-spin" />
                  <span className="text-sm font-medium">পেমেন্ট হিস্ট্রি লোড হচ্ছে...</span>
                </div>
              ) : payments.length === 0 ? (
                <div className="py-16 text-center text-slate-500 flex flex-col items-center justify-center gap-3">
                  <CreditCard className="w-10 h-10 text-slate-700 mb-1" />
                  <div className="font-bold text-slate-300 text-base">কোনো পেমেন্ট রিকোয়েস্ট পাওয়া যায়নি</div>
                  <div className="text-xs text-slate-500 max-w-sm">
                    ব্যবহারকারীরা বিকাশ বা নগদে ২০০ টাকা পাঠিয়ে TrxID সাবমিট করলে এখানে দেখতে পাবেন।
                  </div>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs sm:text-sm">
                    <thead>
                      <tr className="border-b border-slate-800 text-slate-400 text-xs">
                        <th className="pb-3 pl-3 font-semibold">তারিখ ও সময়</th>
                        <th className="pb-3 font-semibold">ব্যবহারকারী (User)</th>
                        <th className="pb-3 font-semibold">মাধ্যম</th>
                        <th className="pb-3 font-semibold">TrxID</th>
                        <th className="pb-3 font-semibold">পরিমাণ</th>
                        <th className="pb-3 font-semibold">স্ট্যাটাস</th>
                        <th className="pb-3 font-semibold">মেয়াদ (Expiry)</th>
                        <th className="pb-3 pr-3 text-right font-semibold">অ্যাকশন</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60 font-mono">
                      {payments
                        .filter(p => {
                          if (paymentFilter === 'pending') return p.status === 'pending';
                          if (paymentFilter === 'approved') return p.status === 'approved';
                          if (paymentFilter === 'rejected') return p.status === 'rejected';
                          return true;
                        })
                        .filter(p => {
                          if (!paymentSearch.trim()) return true;
                          const q = paymentSearch.toLowerCase();
                          return (
                            p.trxId.toLowerCase().includes(q) ||
                            p.userEmail.toLowerCase().includes(q) ||
                            p.userName.toLowerCase().includes(q)
                          );
                        })
                        .map(p => {
                          const isApproving = approvingPaymentId === p.id;
                          const isRejecting = rejectingPaymentId === p.id;
                          return (
                            <tr key={p.id} className="hover:bg-slate-800/30 transition-colors">
                              <td className="py-3 pl-3 text-slate-300 font-sans text-xs">
                                <div>{new Date(p.createdAt).toLocaleDateString()}</div>
                                <div className="text-[10px] text-slate-500 font-mono">
                                  {new Date(p.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                </div>
                              </td>

                              <td className="py-3 font-sans">
                                <div className="font-bold text-white text-xs sm:text-sm">{p.userName || 'User'}</div>
                                <div className="text-purple-300 font-mono text-[11px] truncate max-w-[180px]" title={p.userEmail}>
                                  {p.userEmail}
                                </div>
                              </td>

                              <td className="py-3 font-sans">
                                <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-bold uppercase ${
                                  p.method === 'nagad' ? 'bg-[#F7941D]/20 text-[#F7941D]' : 'bg-[#E2136E]/20 text-[#E2136E]'
                                }`}>
                                  {p.method}
                                </span>
                              </td>

                              <td className="py-3">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-bold text-yellow-300 font-mono text-xs tracking-wider">{p.trxId}</span>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      navigator.clipboard.writeText(p.trxId);
                                      setCopiedPaymentTrx(p.id);
                                      setTimeout(() => setCopiedPaymentTrx(null), 2000);
                                    }}
                                    className="p-1 hover:bg-slate-800 rounded text-slate-400 hover:text-white transition-colors"
                                    title="Copy TrxID"
                                  >
                                    {copiedPaymentTrx === p.id ? (
                                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                                    ) : (
                                      <Copy className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                </div>
                              </td>

                              <td className="py-3 font-sans font-extrabold text-white">
                                ৳{p.amount}
                              </td>

                              <td className="py-3 font-sans">
                                {p.status === 'approved' ? (
                                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 text-xs font-semibold border border-emerald-500/30">
                                    <CheckCircle2 className="w-3 h-3" /> অনুমোদিত
                                  </span>
                                ) : p.status === 'rejected' ? (
                                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-rose-500/20 text-rose-400 text-xs font-semibold border border-rose-500/30">
                                    <AlertTriangle className="w-3 h-3" /> বাতিল
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 text-xs font-semibold border border-amber-500/30">
                                    <Clock className="w-3 h-3" /> অপেক্ষমাণ
                                  </span>
                                )}
                              </td>

                              <td className="py-3 font-sans text-xs text-slate-400 tabular-nums">
                                {p.expiresAt ? (
                                  <span className="text-emerald-300 font-medium">
                                    {formatExpiryDate(p.expiresAt)}
                                  </span>
                                ) : (
                                  '১ মাস (Pending)'
                                )}
                              </td>

                              <td className="py-3 pr-3 text-right">
                                {p.status === 'pending' ? (
                                  <div className="flex items-center justify-end gap-2">
                                    <button
                                      type="button"
                                      disabled={isApproving || isRejecting}
                                      onClick={() => handleAdminApprovePayment(p)}
                                      className="px-3 py-1.5 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 disabled:opacity-50 text-white rounded-lg text-xs font-bold flex items-center gap-1 shadow-md shadow-emerald-950/40 transition-all cursor-pointer"
                                      title="১ মাসের Unlimited প্রসেসিং অনুমোদন করুন"
                                    >
                                      {isApproving ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                      ) : (
                                        <CheckCircle2 className="w-3.5 h-3.5" />
                                      )}
                                      <span>অনুমোদন</span>
                                    </button>

                                    <button
                                      type="button"
                                      disabled={isApproving || isRejecting}
                                      onClick={() => handleAdminRejectPayment(p)}
                                      className="px-2.5 py-1.5 bg-rose-950/40 hover:bg-rose-900/60 border border-rose-800/40 text-rose-300 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                                      title="বাতিল করুন"
                                    >
                                      <span>বাতিল</span>
                                    </button>
                                  </div>
                                ) : p.status === 'approved' ? (
                                  <span className="text-xs text-emerald-400 font-semibold font-sans">
                                    Active Unlimited
                                  </span>
                                ) : (
                                  <span className="text-xs text-rose-400 font-sans" title={p.rejectionReason}>
                                    Rejected
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Admin Notification Preview & Deletion Modal */}
      {viewingAdminNotif && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-5 animate-in zoom-in-95 duration-150">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-3">
                <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${
                  viewingAdminNotif.type === 'subscription_request' || !!viewingAdminNotif.paymentId
                    ? 'bg-pink-500/20 text-pink-400'
                    : viewingAdminNotif.targetUid === 'all'
                      ? (viewingAdminNotif.type === 'warning' ? 'bg-amber-500/10 text-amber-400' : viewingAdminNotif.type === 'success' ? 'bg-emerald-500/10 text-emerald-400' : 'bg-blue-500/10 text-blue-400')
                      : 'bg-purple-500/10 text-purple-400'
                }`}>
                  {viewingAdminNotif.type === 'subscription_request' || !!viewingAdminNotif.paymentId ? (
                    <CreditCard className="w-5 h-5 text-pink-400" />
                  ) : viewingAdminNotif.targetUid === 'all' ? (
                    viewingAdminNotif.type === 'warning' ? <AlertTriangle className="w-5 h-5" /> :
                    viewingAdminNotif.type === 'success' ? <CheckCircle className="w-5 h-5" /> :
                    <Info className="w-5 h-5" />
                  ) : (
                    <UserPlus className="w-5 h-5" />
                  )}
                </div>
                <div>
                  <h3 className="font-bold text-slate-100 text-lg">
                    {viewingAdminNotif.type === 'subscription_request' || !!viewingAdminNotif.paymentId
                      ? 'সাবস্ক্রিপশন পেমেন্ট রিকোয়েস্ট'
                      : viewingAdminNotif.userName || (viewingAdminNotif.targetUid === 'all' ? 'Global Notice' : 'New User Registration')}
                  </h3>
                  <div className="text-xs text-slate-500 flex items-center gap-2 mt-0.5">
                    <span>{viewingAdminNotif.createdAt ? new Date(viewingAdminNotif.createdAt).toLocaleString() : 'Unknown date'}</span>
                    <span>•</span>
                    <span className="font-mono text-[11px] text-slate-400">ID: {viewingAdminNotif.id}</span>
                  </div>
                </div>
              </div>

              <button
                onClick={() => setViewingAdminNotif(null)}
                className="text-slate-500 hover:text-slate-300 p-1.5 rounded-lg hover:bg-slate-800 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex flex-wrap gap-2">
              <span className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg ${
                viewingAdminNotif.type === 'subscription_request' || !!viewingAdminNotif.paymentId
                  ? 'bg-pink-500/10 text-pink-300 border border-pink-500/20'
                  : viewingAdminNotif.targetUid === 'all' ? 'bg-emerald-500/10 text-emerald-300 border border-emerald-500/20' : 'bg-purple-500/10 text-purple-300 border border-purple-500/20'
              }`}>
                {viewingAdminNotif.type === 'subscription_request' || !!viewingAdminNotif.paymentId ? (
                  <>
                    <CreditCard className="w-3.5 h-3.5 text-pink-400" />
                    <span>১ মাস Unlimited Plan (৳200)</span>
                  </>
                ) : viewingAdminNotif.targetUid === 'all' ? (
                  <>
                    <Globe className="w-3.5 h-3.5" />
                    <span>Broadcast to All Users</span>
                  </>
                ) : (
                  <>
                    <Shield className="w-3.5 h-3.5" />
                    <span>Direct Admin Alert</span>
                  </>
                )}
              </span>

              {viewingAdminNotif.method && (
                <span className={`inline-flex items-center gap-1 text-xs font-bold px-2.5 py-1 rounded-lg uppercase ${
                  viewingAdminNotif.method === 'nagad' ? 'bg-[#F7941D]/20 text-[#F7941D]' : 'bg-[#E2136E]/20 text-[#E2136E]'
                }`}>
                  {viewingAdminNotif.method} Send Money
                </span>
              )}
            </div>

            {/* If subscription request, render detailed breakdown & approve button */}
            {viewingAdminNotif.type === 'subscription_request' || !!viewingAdminNotif.paymentId ? (
              <div className="p-4 bg-slate-950/90 border border-slate-800 rounded-xl space-y-3.5 text-sm">
                <div className="flex justify-between items-center border-b border-slate-850 pb-2">
                  <span className="text-slate-400 text-xs">প্ল্যানের ধরন:</span>
                  <span className="font-bold text-white">আনলিমিটেড প্রসেসিং (১ মাস)</span>
                </div>

                <div className="flex justify-between items-center">
                  <span className="text-slate-400 text-xs">মূল্য:</span>
                  <span className="font-extrabold text-emerald-400 text-base">৳{viewingAdminNotif.amount || 200}</span>
                </div>

                {viewingAdminNotif.userEmail && (
                  <div className="flex justify-between items-center">
                    <span className="text-slate-400 text-xs">ইউজার ইমেইল (লগইন):</span>
                    <span className="font-mono text-purple-300 text-xs font-medium">{viewingAdminNotif.userEmail}</span>
                  </div>
                )}

                {viewingAdminNotif.userName && (
                  <div className="flex justify-between items-center">
                    <span className="text-slate-400 text-xs">নাম:</span>
                    <span className="text-slate-200 text-xs">{viewingAdminNotif.userName}</span>
                  </div>
                )}

                {viewingAdminNotif.trxId && (
                  <div className="flex justify-between items-center bg-slate-900 p-2.5 rounded-lg border border-purple-500/20">
                    <span className="text-slate-400 text-xs font-medium">Transaction ID:</span>
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-bold text-yellow-300 text-sm tracking-wider">{viewingAdminNotif.trxId}</span>
                      <button
                        type="button"
                        onClick={() => {
                          if (viewingAdminNotif.trxId) {
                            navigator.clipboard.writeText(viewingAdminNotif.trxId);
                            setCopiedPaymentTrx(viewingAdminNotif.id);
                            setTimeout(() => setCopiedPaymentTrx(null), 2000);
                          }
                        }}
                        className="p-1 hover:bg-slate-800 rounded text-slate-400 hover:text-white"
                        title="Copy TrxID"
                      >
                        {copiedPaymentTrx === viewingAdminNotif.id ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                )}

                {/* Direct Action Buttons Inside Notification Modal */}
                <div className="pt-2 flex flex-col gap-2">
                  <button
                    type="button"
                    disabled={approvingPaymentId === (viewingAdminNotif.paymentId || viewingAdminNotif.id.replace('notif_', ''))}
                    onClick={() => handleAdminApprovePayment({
                      id: viewingAdminNotif.paymentId || viewingAdminNotif.id.replace('notif_', ''),
                      userId: viewingAdminNotif.userUid,
                      userEmail: viewingAdminNotif.userEmail,
                      userName: viewingAdminNotif.userName,
                      trxId: viewingAdminNotif.trxId,
                      amount: viewingAdminNotif.amount,
                      method: viewingAdminNotif.method
                    })}
                    className="w-full py-3 px-4 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 disabled:opacity-50 text-white rounded-xl font-bold text-sm flex items-center justify-center gap-2 shadow-lg shadow-emerald-950/40 cursor-pointer transition-all"
                  >
                    {approvingPaymentId === (viewingAdminNotif.paymentId || viewingAdminNotif.id.replace('notif_', '')) ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>অনুমোদন হচ্ছে...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-4 h-4" />
                        <span>Approve Subscription (১ মাস Unlimited অনুমোদন করুন)</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => handleAdminRejectPayment({
                      id: viewingAdminNotif.paymentId || viewingAdminNotif.id.replace('notif_', ''),
                      userId: viewingAdminNotif.userUid,
                      userEmail: viewingAdminNotif.userEmail,
                      userName: viewingAdminNotif.userName,
                      trxId: viewingAdminNotif.trxId
                    })}
                    className="w-full py-2 px-3 bg-rose-950/40 hover:bg-rose-900/60 border border-rose-800/40 text-rose-300 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <span>Reject Payment (বাতিল করুন)</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="p-4 bg-slate-950/80 border border-slate-800 rounded-xl space-y-3">
                <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">Message Content</div>
                <div className="text-sm text-slate-200 leading-relaxed whitespace-pre-wrap font-sans">
                  {viewingAdminNotif.message}
                </div>

                {viewingAdminNotif.userEmail && (
                  <div className="pt-2 border-t border-slate-850 flex items-center justify-between text-xs">
                    <span className="text-slate-400">Registered Email:</span>
                    <span className="font-mono text-purple-300 font-medium">{viewingAdminNotif.userEmail}</span>
                  </div>
                )}
              </div>
            )}

            <div className="flex items-center justify-between pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => handleDeleteServerNotif(viewingAdminNotif.id)}
                disabled={deletingNotifId === viewingAdminNotif.id}
                className="px-4 py-2 bg-rose-950/50 hover:bg-rose-900/80 border border-rose-800/80 text-rose-300 rounded-xl text-xs font-bold flex items-center gap-2 transition-all shadow-md disabled:opacity-50"
              >
                {deletingNotifId === viewingAdminNotif.id ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Trash2 className="w-4 h-4 text-rose-400" />
                )}
                <span>Delete from Server</span>
              </button>

              <button
                type="button"
                onClick={() => setViewingAdminNotif(null)}
                className="px-5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs rounded-xl transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* All Users Fetch Confirmation Modal */}
      {allUsersModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4 animate-in fade-in duration-150">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 max-w-md w-full shadow-2xl relative space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-purple-500/10 border border-purple-500/20 flex items-center justify-center text-purple-400 shrink-0">
                <Users className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-lg font-bold text-white">Load All User Accounts</h3>
                <p className="text-xs text-slate-400">Single-page comprehensive view</p>
              </div>
            </div>

            <div className="p-4 bg-slate-950/70 border border-slate-800 rounded-xl space-y-2.5 text-xs text-slate-300 leading-relaxed">
              <div className="flex items-start gap-2 text-amber-300">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>This action will perform a full scan of all user records in your Firestore database.</span>
              </div>
              <p className="text-slate-400">
                Once loaded, all users are cached in your active session. All sorting, filtering, and searches will execute instantly in-memory with <strong className="text-emerald-400 font-semibold">0 extra Firestore reads</strong>.
              </p>
            </div>

            {allUsersError && (
              <div className="p-3 bg-rose-950/40 border border-rose-800/60 rounded-xl text-xs text-rose-300 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400" />
                <span>{allUsersError}</span>
              </div>
            )}

            <div className="flex justify-end items-center gap-3 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setAllUsersModalOpen(false)}
                disabled={isFetchingAllUsers}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl font-semibold text-xs transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={fetchAllUsers}
                disabled={isFetchingAllUsers}
                className="px-5 py-2 bg-purple-600 hover:bg-purple-500 text-white rounded-xl font-bold text-xs flex items-center gap-2 transition-all shadow-lg shadow-purple-900/30 disabled:opacity-50"
              >
                {isFetchingAllUsers ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Loading All Users...</span>
                  </>
                ) : (
                  <>
                    <Users className="w-3.5 h-3.5" />
                    <span>Load All Users</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete User Confirmation Modal */}
      {userToDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-in fade-in duration-150">
          <div className="bg-slate-900 border border-rose-800/60 rounded-2xl p-6 max-w-md w-full shadow-2xl shadow-rose-950/50 relative space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-center text-rose-400 shrink-0">
                  <Trash2 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-lg font-bold text-white">Delete User Account</h3>
                  <p className="text-xs text-rose-400 font-medium">Permanent Database Action</p>
                </div>
              </div>
              <button
                onClick={() => !isDeletingUser && setUserToDelete(null)}
                disabled={isDeletingUser}
                className="text-slate-500 hover:text-slate-300 p-1.5 rounded-lg hover:bg-slate-800 transition-colors disabled:opacity-50"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 bg-slate-950/80 border border-slate-800/80 rounded-xl space-y-2.5 text-xs text-slate-300">
              <div className="flex items-center gap-3 pb-2.5 border-b border-slate-850">
                <img 
                  src={userToDelete.photoURL || 'https://via.placeholder.com/36'} 
                  alt="" 
                  className="w-9 h-9 rounded-full border border-slate-700 shrink-0" 
                />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-slate-100 truncate text-sm">{userToDelete.name || 'User'}</div>
                  <div className="text-purple-300 font-mono text-xs truncate">{userToDelete.email}</div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 pt-1 text-slate-400">
                <div>Plan: <span className="text-slate-200 font-semibold capitalize">{userToDelete.plan || 'Free'}</span></div>
                <div>Credits: <span className="text-slate-200 font-semibold">{userToDelete.unlimited ? '∞' : (userToDelete.credits || 0).toLocaleString()}</span></div>
                <div>Processed: <span className="text-slate-200 font-semibold">{(userToDelete.totalProcessedImages || 0).toLocaleString()}</span></div>
                <div>Joined: <span className="text-slate-200 font-semibold">{userToDelete.joinDate ? new Date(userToDelete.joinDate).toLocaleDateString() : 'N/A'}</span></div>
              </div>
            </div>

            <div className="p-3.5 bg-rose-950/30 border border-rose-800/40 rounded-xl text-xs text-rose-200 flex items-start gap-2.5 leading-relaxed">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>
                Are you sure you want to permanently delete this user document from the Firestore database? This action cannot be undone.
              </span>
            </div>

            <div className="flex justify-end items-center gap-3 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setUserToDelete(null)}
                disabled={isDeletingUser}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl font-semibold text-xs transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmDeleteUser}
                disabled={isDeletingUser}
                className="px-5 py-2 bg-rose-600 hover:bg-rose-500 text-white rounded-xl font-bold text-xs flex items-center gap-2 transition-all shadow-lg shadow-rose-950/50 disabled:opacity-50"
              >
                {isDeletingUser ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Deleting User...</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete User</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Reset Plan to Zero Confirmation Modal */}
      {userToResetPlan && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-in fade-in duration-150">
          <div className="bg-slate-900 border border-amber-500/40 rounded-2xl p-6 max-w-md w-full shadow-2xl shadow-amber-950/40 relative space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
                  <RotateCcw className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-lg font-bold text-white">Reset Plan to Zero</h3>
                  <p className="text-xs text-amber-400 font-medium">Expire Subscription & Zero Credits</p>
                </div>
              </div>
              <button
                onClick={() => !isResettingPlan && setUserToResetPlan(null)}
                disabled={isResettingPlan}
                className="text-slate-500 hover:text-slate-300 p-1.5 rounded-lg hover:bg-slate-800 transition-colors disabled:opacity-50"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 bg-slate-950/80 border border-slate-800/80 rounded-xl space-y-2.5 text-xs text-slate-300">
              <div className="flex items-center gap-3 pb-2.5 border-b border-slate-850">
                <img 
                  src={userToResetPlan.photoURL || 'https://via.placeholder.com/36'} 
                  alt="" 
                  className="w-9 h-9 rounded-full border border-slate-700 shrink-0" 
                />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-slate-100 truncate text-sm">{userToResetPlan.name || 'User'}</div>
                  <div className="text-purple-300 font-mono text-xs truncate">{userToResetPlan.email}</div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 pt-1 text-slate-400">
                <div>Current Plan: <span className="text-slate-200 font-semibold capitalize">{userToResetPlan.plan || 'Free'}</span></div>
                <div>Current Credits: <span className="text-slate-200 font-semibold">{userToResetPlan.unlimited ? '∞' : (userToResetPlan.credits || 0).toLocaleString()}</span></div>
                <div className="col-span-2">
                  Plan Ending Date:{' '}
                  <span className="text-slate-200 font-mono font-semibold tabular-nums">
                    {isPlanLifetime(userToResetPlan) ? 'Lifetime (No Ending Date)' : (userToResetPlan.planEndDate ? formatExpiryDate(userToResetPlan.planEndDate) : 'No expiration date')}
                  </span>
                </div>
              </div>
            </div>

            <div className="p-3.5 bg-amber-950/30 border border-amber-800/40 rounded-xl text-xs text-amber-200 flex items-start gap-2.5 leading-relaxed">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <span>
                Are you sure you want to <strong>reset this user's plan to zero</strong>? Their available credits will immediately be set to <strong>0</strong>, Unlimited processing will be revoked, and their status will become <strong>Expired</strong> until they pay for a new subscription.
              </span>
            </div>

            <div className="flex justify-end items-center gap-3 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setUserToResetPlan(null)}
                disabled={isResettingPlan}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl font-semibold text-xs transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmResetUserPlan}
                disabled={isResettingPlan}
                className="px-5 py-2 bg-amber-600 hover:bg-amber-500 text-white rounded-xl font-bold text-xs flex items-center gap-2 transition-all shadow-lg shadow-amber-950/50 disabled:opacity-50 cursor-pointer"
              >
                {isResettingPlan ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Resetting to 0...</span>
                  </>
                ) : (
                  <>
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reset Plan to 0</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Dead API Auto-Purge Modal */}
      <DeadApiModal
        isOpen={showDeadApiModal}
        onClose={() => setShowDeadApiModal(false)}
        centralKeys={centralKeys}
        onScanComplete={() => fetchCentralKeys(true)}
      />
    </motion.div>
    </>
  );
};
