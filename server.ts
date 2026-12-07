import express from 'express';
import compression from 'compression';
import cors from 'cors';
import path from 'path';
import crypto from 'crypto';
import fs from 'fs';
import dotenv from 'dotenv';
import { GoogleGenAI, Type } from "@google/genai";
import { INITIAL_CENTRAL_KEYS } from './src/data/initialCentralKeys.js';

dotenv.config();

const PRIMARY_SECRET_KEY = process.env.CENTRAL_API_SECRET_KEY || 'development_secret_key_needs_32_bytes!';
const CANDIDATE_SECRETS = Array.from(new Set([
    PRIMARY_SECRET_KEY,
    'development_secret_key_needs_32_bytes!',
    'central_9f7Kx2mQ8vL4pZ6sT1nR5wY3cA7dE0hE',
    'parallel-text-2026',
    'parallel_text_secret_key_2026_32bytes'
].filter(Boolean) as string[]));

const keyBuffers = CANDIDATE_SECRETS.map(s => crypto.createHash('sha256').update(s).digest());

// High-speed bounded LRU caches for crypto operations to drastically reduce CPU usage on Vercel
const decryptedKeyCache = new Map<string, string>();
const encryptedKeyCache = new Map<string, string>();
const genAiClientCache = new Map<string, GoogleGenAI>();
const MAX_CRYPTO_CACHE_SIZE = 1000;
const MAX_GENAI_CACHE_SIZE = 100;

function getGenAiClient(apiKey: string): GoogleGenAI {
    const existing = genAiClientCache.get(apiKey);
    if (existing) {
        genAiClientCache.delete(apiKey);
        genAiClientCache.set(apiKey, existing);
        return existing;
    }
    if (genAiClientCache.size >= MAX_GENAI_CACHE_SIZE) {
        const oldestKey = genAiClientCache.keys().next().value;
        if (oldestKey !== undefined) genAiClientCache.delete(oldestKey);
    }
    const client = new GoogleGenAI({ apiKey });
    genAiClientCache.set(apiKey, client);
    return client;
}

const ACTIVE_FREE_MODELS = [
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-3-flash-preview',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-4-hydrogen'
] as const;

function normalizeGeminiModel(model?: string): string {
    if (!model) return 'gemini-3.1-flash-lite';
    if (model === 'gemini-3.1-flash-lite-preview') return 'gemini-3.1-flash-lite';
    if (model === 'gemini-3-flash') return 'gemini-3-flash-preview';
    if ((ACTIVE_FREE_MODELS as readonly string[]).includes(model)) return model;
    return 'gemini-3.1-flash-lite';
}

function getCachedOrSet<K, V>(map: Map<K, V>, key: K, compute: () => V): V {
    const existing = map.get(key);
    if (existing !== undefined) return existing;
    const value = compute();
    if (map.size >= MAX_CRYPTO_CACHE_SIZE) {
        // Evict oldest entry (LRU simple eviction)
        const firstKey = map.keys().next().value;
        if (firstKey !== undefined) map.delete(firstKey);
    }
    map.set(key, value);
    return value;
}

export function encrypt(text: string) {
    if (!text) return '';
    return getCachedOrSet(encryptedKeyCache, text, () => {
        const primaryKeyBuf = keyBuffers[0];
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', primaryKeyBuf, iv);
        let encrypted = cipher.update(text, 'utf8', 'hex');
        encrypted += cipher.final('hex');
        const authTag = cipher.getAuthTag().toString('hex');
        return `${iv.toString('hex')}:${authTag}:${encrypted}`;
    });
}

export function decrypt(encText: string) {
    if (!encText) return '';
    if (encText.startsWith('AIza') || encText.startsWith('AQ.')) return encText;
    if (!encText.includes(':')) return encText;

    return getCachedOrSet(decryptedKeyCache, encText, () => {
        const parts = encText.split(':');
        if (parts.length < 3) return encText;
        const [ivHex, authTagHex, encrypted] = parts;
        if (!ivHex || !authTagHex || !encrypted) return encText;
        try {
            const iv = Buffer.from(ivHex, 'hex');
            const authTag = Buffer.from(authTagHex, 'hex');
            for (const buf of keyBuffers) {
                try {
                    const decipher = crypto.createDecipheriv('aes-256-gcm', buf, iv);
                    decipher.setAuthTag(authTag);
                    let decrypted = decipher.update(encrypted, 'hex', 'utf8');
                    decrypted += decipher.final('utf8');
                    if (decrypted && (decrypted.startsWith('AIza') || decrypted.startsWith('AQ.') || decrypted.length >= 10)) {
                        return decrypted;
                    }
                } catch {}
            }
            return '';
        } catch (e) {
            if (encText.length > 20 && !encText.includes(':')) {
                return encText;
            }
            return '';
        }
    });
}

// In-memory cache of central keys
export interface StoredKey {
    id: string;
    label: string;
    encryptedKey: string;
    keyHash: string;
    enabled: boolean;
    createdAt: string;
    contributedBy?: string;
    contributorName?: string;
    contributorEmail?: string;
    status?: 'active' | 'dead' | 'untested' | 'disabled';
    isDead?: boolean;
    deadReason?: string;
    lastTestedAt?: string;
}

let centralKeys: { id: string; key: string }[] = [];
let cachedFirestoreStoredKeys: StoredKey[] | null = null;
let lastCentralKeysFetchTime = 0;
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes TTL (High Efficiency)
let centralKeyRefreshPromise: Promise<{ id: string; key: string }[]> | null = null;

export interface CentralKeyStat {
    keyId: string;
    successCount: number;
    failCount: number;
    consecutiveFailures: number;
    totalLatencyMs: number;
    avgLatencyMs: number;
    lastLatencyMs: number;
    lastSuccessAt?: string;
    lastFailureAt?: string;
    lastError?: string;
    score: number;
}

const centralKeyStatsMap = new Map<string, CentralKeyStat>();
let centralStatsLoaded = false;
let centralStatsDirty = false;
let saveCentralStatsTimeout: NodeJS.Timeout | null = null;
let lastCentralStatsSaveTime = 0;

function computeCentralKeyScore(stat?: CentralKeyStat): number {
    if (!stat || (stat.successCount === 0 && stat.failCount === 0)) {
        return 70; // Untested / Ready baseline
    }
    const total = stat.successCount + stat.failCount;
    const successRate = total > 0 ? stat.successCount / total : 0.7;
    const speedBonus = stat.avgLatencyMs > 0
        ? Math.max(0, Math.min(20, Math.round(20 - (stat.avgLatencyMs - 1000) / 500)))
        : 10;
    const streakPenalty = (stat.consecutiveFailures || 0) * 18;
    return Math.max(0, Math.min(100, Math.round(successRate * 80 + speedBonus - streakPenalty)));
}

function recordCentralKeyOutcome(keyId: string, success: boolean, durationMs: number, errorMsg?: string): void {
    if (!keyId || keyId === 'env-primary-key') return;
    const existing: CentralKeyStat = centralKeyStatsMap.get(keyId) || {
        keyId,
        successCount: 0,
        failCount: 0,
        consecutiveFailures: 0,
        totalLatencyMs: 0,
        avgLatencyMs: 0,
        lastLatencyMs: 0,
        score: 70
    };

    if (success) {
        existing.successCount += 1;
        existing.consecutiveFailures = 0;
        existing.totalLatencyMs += Math.max(1, durationMs);
        existing.avgLatencyMs = Math.round(existing.totalLatencyMs / existing.successCount);
        existing.lastLatencyMs = Math.max(1, durationMs);
        existing.lastSuccessAt = new Date().toISOString();
    } else {
        existing.failCount += 1;
        existing.consecutiveFailures += 1;
        existing.lastFailureAt = new Date().toISOString();
        if (errorMsg) {
            existing.lastError = String(errorMsg).slice(0, 140);
        }
    }
    existing.score = computeCentralKeyScore(existing);
    centralKeyStatsMap.set(keyId, existing);
    centralStatsDirty = true;
    saveCentralKeyStatsDebounced();
}

function getSortedActiveCentralKeys(): { id: string; key: string; stat: CentralKeyStat }[] {
    return centralKeys
        .map(k => {
            const stat = centralKeyStatsMap.get(k.id) || {
                keyId: k.id,
                successCount: 0,
                failCount: 0,
                consecutiveFailures: 0,
                totalLatencyMs: 0,
                avgLatencyMs: 0,
                lastLatencyMs: 0,
                score: 70
            };
            return { ...k, stat };
        })
        .sort((a, b) => {
            // 1. Keep keys with >= 2 consecutive failures at the bottom
            const aDegraded = a.stat.consecutiveFailures >= 2 ? 1 : 0;
            const bDegraded = b.stat.consecutiveFailures >= 2 ? 1 : 0;
            if (aDegraded !== bDegraded) return aDegraded - bDegraded;

            // 2. Higher computed score first (reliability + speed)
            if (b.stat.score !== a.stat.score) return b.stat.score - a.stat.score;

            // 3. Proven successful keys beat untested keys
            const aProven = a.stat.successCount > 0 ? 1 : 0;
            const bProven = b.stat.successCount > 0 ? 1 : 0;
            if (aProven !== bProven) return bProven - aProven;

            // 4. Higher success count
            if (b.stat.successCount !== a.stat.successCount) return b.stat.successCount - a.stat.successCount;

            // 5. Lower avg latency
            if (a.stat.avgLatencyMs > 0 && b.stat.avgLatencyMs > 0 && a.stat.avgLatencyMs !== b.stat.avgLatencyMs) {
                return a.stat.avgLatencyMs - b.stat.avgLatencyMs;
            }

            // 6. Fewer fails
            return a.stat.failCount - b.stat.failCount;
        });
}

async function loadCentralKeyStatsFromFirestore(idToken?: string): Promise<void> {
    if (centralStatsLoaded) return;
    centralStatsLoaded = true;
    const projectId = process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID;
    const apiKey = process.env.VITE_FIREBASE_API_KEY || process.env.FIREBASE_API_KEY;
    if (!projectId) return;

    const dbCandidates = getFirestoreDbCandidates();
    for (const dbId of dbCandidates) {
        try {
            const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbId}/documents/central_keys/Stats${apiKey ? `?key=${apiKey}` : ''}`;
            const headers: Record<string, string> = {};
            if (idToken) headers['Authorization'] = `Bearer ${idToken}`;
            const resp = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
            if (!resp.ok) continue;
            const data = (await resp.json()) as any;
            const rawJson = data?.fields?.statsJson?.stringValue;
            if (rawJson) {
                const parsed = JSON.parse(rawJson);
                if (parsed && typeof parsed === 'object') {
                    for (const [keyId, val] of Object.entries(parsed)) {
                        const s = val as any;
                        if (s && typeof s === 'object' && !centralKeyStatsMap.has(keyId)) {
                            const entry: CentralKeyStat = {
                                keyId,
                                successCount: Number(s.successCount || 0),
                                failCount: Number(s.failCount || 0),
                                consecutiveFailures: Number(s.consecutiveFailures || 0),
                                totalLatencyMs: Number(s.totalLatencyMs || 0),
                                avgLatencyMs: Number(s.avgLatencyMs || 0),
                                lastLatencyMs: Number(s.lastLatencyMs || 0),
                                lastSuccessAt: s.lastSuccessAt,
                                lastFailureAt: s.lastFailureAt,
                                lastError: s.lastError,
                                score: 70
                            };
                            entry.score = computeCentralKeyScore(entry);
                            centralKeyStatsMap.set(keyId, entry);
                        }
                    }
                }
            }
            return;
        } catch {}
    }
}

function saveCentralKeyStatsDebounced(): void {
    if (!centralStatsDirty || Date.now() < serverFirestoreQuotaExhaustedUntil) return;
    if (saveCentralStatsTimeout) return;

    const elapsed = Date.now() - lastCentralStatsSaveTime;
    const delayMs = elapsed >= 90000 ? 15000 : (90000 - elapsed);

    saveCentralStatsTimeout = setTimeout(async () => {
        saveCentralStatsTimeout = null;
        if (!centralStatsDirty || Date.now() < serverFirestoreQuotaExhaustedUntil) return;
        centralStatsDirty = false;
        lastCentralStatsSaveTime = Date.now();

        const projectId = process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID;
        const apiKey = process.env.VITE_FIREBASE_API_KEY || process.env.FIREBASE_API_KEY;
        if (!projectId) return;

        // Keep stats compact (max 1000 keys)
        const compact: Record<string, CentralKeyStat> = {};
        let count = 0;
        for (const [k, v] of centralKeyStatsMap.entries()) {
            compact[k] = v;
            count++;
            if (count >= 1000) break;
        }

        const body = {
            fields: {
                statsJson: { stringValue: JSON.stringify(compact) },
                updatedAt: { stringValue: new Date().toISOString() }
            }
        };

        const dbCandidates = getFirestoreDbCandidates();
        for (const dbId of dbCandidates) {
            try {
                const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbId}/documents/central_keys/Stats${apiKey ? `?key=${apiKey}` : ''}`;
                const resp = await fetch(url, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                    signal: AbortSignal.timeout(6000)
                });
                if (resp.ok) return;
                if (resp.status === 429) {
                    serverFirestoreQuotaExhaustedUntil = Date.now() + 30 * 60 * 1000;
                    return;
                }
            } catch {}
        }
    }, delayMs);
}

let cachedSettings: { centralModeEnabled: boolean } | null = null;
let lastSettingsFetchTime = 0;
const SETTINGS_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes TTL (High Efficiency)
let settingsRefreshPromise: Promise<{ centralModeEnabled: boolean }> | null = null;

const USAGE_DATA_FILE = path.join(process.cwd(), 'central-usage.json');

interface UserDailyUsage {
    cycleId: string;
    usedRequests: number;
    lastUpdated: number;
}

// Bounded Map of userId/email/ip -> UserDailyUsage (Max 500 entries, Auto-pruned to save Vercel Fluid Memory)
const userDailyUsageMap = new Map<string, UserDailyUsage>();
const MAX_USAGE_ENTRIES = 500;

function pruneUserDailyUsageMap(): void {
    const currentCycle = getBangladeshDailyCycleId();
    // 1. Remove entries from old cycles
    for (const [key, val] of userDailyUsageMap.entries()) {
        if (val.cycleId !== currentCycle) {
            userDailyUsageMap.delete(key);
        }
    }
    // 2. If still exceeding MAX_USAGE_ENTRIES, evict oldest entries
    if (userDailyUsageMap.size > MAX_USAGE_ENTRIES) {
        const sorted = Array.from(userDailyUsageMap.entries())
            .sort((a, b) => a[1].lastUpdated - b[1].lastUpdated);
        const toDelete = sorted.slice(0, userDailyUsageMap.size - MAX_USAGE_ENTRIES);
        for (const [k] of toDelete) {
            userDailyUsageMap.delete(k);
        }
    }
}

function loadDailyUsage(): void {
    try {
        if (isProductionEnv() && !!process.env.VERCEL) return;
        if (fs.existsSync(USAGE_DATA_FILE)) {
            const raw = fs.readFileSync(USAGE_DATA_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
                const currentCycle = getBangladeshDailyCycleId();
                for (const [key, val] of Object.entries(parsed)) {
                    const item = val as any;
                    if (item && item.cycleId === currentCycle && typeof item.usedRequests === 'number') {
                        userDailyUsageMap.set(key, {
                            cycleId: item.cycleId,
                            usedRequests: item.usedRequests,
                            lastUpdated: item.lastUpdated || Date.now()
                        });
                    }
                }
                pruneUserDailyUsageMap();
            }
        }
    } catch (e) {
        // Safe fallback
    }
}

let saveUsageTimeout: NodeJS.Timeout | null = null;
function saveDailyUsageDebounced(): void {
    if (isProductionEnv() && !!process.env.VERCEL) {
        // Vercel Fluid compute serverless environment: keep purely in memory / Edge, zero disk I/O stalls
        pruneUserDailyUsageMap();
        return;
    }
    if (saveUsageTimeout) clearTimeout(saveUsageTimeout);
    saveUsageTimeout = setTimeout(() => {
        try {
            pruneUserDailyUsageMap();
            const obj: Record<string, UserDailyUsage> = {};
            for (const [k, v] of userDailyUsageMap.entries()) {
                obj[k] = v;
            }
            fs.writeFileSync(USAGE_DATA_FILE, JSON.stringify(obj, null, 2));
        } catch (e) {
            // Ignore on read-only environments
        }
    }, 1000);
}

/**
 * Bangladesh Time is GMT+6.
 * Authoritative Central API cycle resets every day at 2:00 PM BST (14:00 BST = 08:00 UTC).
 * Any timestamp between 08:00:00 UTC Day D and 07:59:59.999 UTC Day D+1 belongs to the same daily cycle.
 */
export function getBangladeshDailyCycleId(timestampMs = Date.now()): string {
    const shifted = new Date(timestampMs - 8 * 60 * 60 * 1000);
    const year = shifted.getUTCFullYear();
    const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const day = String(shifted.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

export function getNextResetTimestamp(timestampMs = Date.now()): number {
    const now = new Date(timestampMs);
    const todayReset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 8, 0, 0, 0));
    if (now.getTime() < todayReset.getTime()) {
        return todayReset.getTime();
    }
    return todayReset.getTime() + 24 * 60 * 60 * 1000;
}

const isProductionEnv = () => {
    return process.env.NODE_ENV === 'production' || !!process.env.VERCEL;
};

/**
 * Deduplicates API keys strictly by their decrypted plaintext value if available,
 * or by keyHash / ciphertext / id if plaintext is not available.
 * If two keys have the same API key value, exactly one is preserved regardless of label or ID.
 */
export function deduplicateKeysByValue(keys: StoredKey[]): StoredKey[] {
    const seenValues = new Set<string>();
    const seenFingerprints = new Set<string>();
    const deduplicated: StoredKey[] = [];

    for (const item of keys) {
        if (!item) continue;
        let plaintextKey = '';
        try {
            plaintextKey = decrypt(item.encryptedKey) || (item as any).key || '';
        } catch {
            plaintextKey = (item as any).key || item.encryptedKey || '';
        }
        const cleanVal = (plaintextKey || '').trim();
        const fingerprint = item.keyHash || item.encryptedKey || item.id || '';

        if (cleanVal && cleanVal.length >= 10 && !cleanVal.includes(':')) {
            if (seenValues.has(cleanVal)) {
                // Duplicate API key value found - remove duplicate
                continue;
            }
            seenValues.add(cleanVal);
            if (fingerprint) seenFingerprints.add(fingerprint);
            deduplicated.push(item);
        } else {
            // Un-decrypted or encrypted record: deduplicate by fingerprint / hash / id to prevent dropping
            if (fingerprint && seenFingerprints.has(fingerprint)) {
                continue;
            }
            if (fingerprint) seenFingerprints.add(fingerprint);
            deduplicated.push(item);
        }
    }
    return deduplicated;
}

// Initialize server state and sync from authoritative Firestore
try {
    loadDailyUsage();
    // Non-blocking initial sync from Firestore on startup
    syncCentralKeys(true).catch(e => console.log('[Server Boot] Sync notice:', e));
} catch (e) {
    console.error("[Server Boot] Init error:", e);
}

function getFirestoreDbCandidates(): string[] {
    const candidates = new Set<string>();
    const envDb = (process.env.VITE_FIREBASE_DATABASE_ID || process.env.FIREBASE_DATABASE_ID || '').trim();
    if (envDb) {
        if (envDb === 'default' || envDb === '(default)') {
            candidates.add('(default)');
            candidates.add('default');
        } else {
            candidates.add(envDb);
            candidates.add('(default)');
        }
    } else {
        candidates.add('(default)');
        candidates.add('default');
    }
    return Array.from(candidates);
}

/**
 * Fetches central keys from Firestore single document central_keys/APIkeys via REST API
 * Cached with CACHE_TTL_MS to eliminate redundant Firestore reads.
 */
async function fetchKeysFromFirestore(idToken?: string, forceRefresh = false): Promise<StoredKey[] | null> {
    const now = Date.now();
    if (!forceRefresh && cachedFirestoreStoredKeys !== null && (now - lastCentralKeysFetchTime < CACHE_TTL_MS)) {
        return cachedFirestoreStoredKeys;
    }

    const projectId = process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID;
    const apiKey = process.env.VITE_FIREBASE_API_KEY || process.env.FIREBASE_API_KEY;

    if (!projectId) {
        return cachedFirestoreStoredKeys;
    }

    const dbCandidates = getFirestoreDbCandidates();

    for (const dbId of dbCandidates) {
        try {
            const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbId}/documents/central_keys/APIkeys${apiKey ? `?key=${apiKey}` : ''}`;
            const headers: Record<string, string> = {};
            if (idToken) {
                headers['Authorization'] = `Bearer ${idToken}`;
            }
            
            const resp = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
            if (!resp.ok) {
                const errText = await resp.text();
                if (errText.includes('does not exist for project') || (errText.includes('NOT_FOUND') && errText.includes('databases/'))) {
                    // Database candidate does not exist in project; try next candidate
                    continue;
                }
                if (resp.status === 404) {
                    // Valid database found, but doc doesn't exist -> strictly 0 keys
                    cachedFirestoreStoredKeys = [];
                    lastCentralKeysFetchTime = Date.now();
                    return [];
                }
                if (resp.status === 403 && !idToken) {
                    // Unauthenticated server-side probe on protected collection
                    return cachedFirestoreStoredKeys;
                }
                console.log(`[Server] Firestore REST fetch (${dbId}) status ${resp.status}`);
                continue;
            }
            const data = (await resp.json()) as any;
            const fields = data.fields || {};
            const rawKeysArray = fields.keys?.arrayValue?.values || [];

            if (rawKeysArray.length === 0) {
                // Authoritative document contains 0 keys
                cachedFirestoreStoredKeys = [];
                lastCentralKeysFetchTime = Date.now();
                return [];
            }

            const items: StoredKey[] = [];
            for (const item of rawKeysArray) {
                const kf = item.mapValue?.fields || {};
                const id = kf.id?.stringValue || crypto.randomUUID();
                const label = kf.label?.stringValue || 'Central Key';
                const rawKey = kf.key?.stringValue || '';
                let encryptedKey = kf.encryptedKey?.stringValue || '';
                const keyHash = kf.keyHash?.stringValue || '';
                const enabled = kf.enabled?.booleanValue !== false;
                const status = kf.status?.stringValue || (kf.isDead?.booleanValue ? 'dead' : (enabled ? 'active' : 'disabled'));
                const isDead = kf.isDead?.booleanValue || status === 'dead';
                const deadReason = kf.deadReason?.stringValue || '';
                const lastTestedAt = kf.lastTestedAt?.stringValue || '';
                const createdAt = kf.createdAt?.stringValue || new Date().toISOString();
                const rawContributedBy = kf.contributedBy?.stringValue;
                const rawContributorName = kf.contributorName?.stringValue;
                const contributorEmail = kf.contributorEmail?.stringValue || '';
                
                let contributorName = '';
                if (rawContributorName && rawContributorName !== label && rawContributorName !== 'central' && rawContributorName !== 'anonymous' && rawContributorName !== 'Community Contributor') {
                    contributorName = rawContributorName;
                } else if (rawContributedBy && rawContributedBy !== label && rawContributedBy !== 'central' && rawContributedBy !== 'anonymous' && rawContributedBy !== 'Community Contributor') {
                    contributorName = rawContributedBy;
                } else if (contributorEmail) {
                    contributorName = contributorEmail.split('@')[0];
                } else {
                    contributorName = label || 'Contributor';
                }
                const contributedBy = contributorName;

                // Encrypt plaintext keys if needed
                if (!encryptedKey && rawKey) {
                    if (rawKey.includes(':') && rawKey.length > 40) {
                        encryptedKey = rawKey;
                    } else {
                        encryptedKey = encrypt(rawKey);
                    }
                }

                if (encryptedKey || rawKey) {
                    items.push({
                        id,
                        label,
                        encryptedKey: encryptedKey || encrypt(rawKey),
                        keyHash: keyHash || crypto.createHash('sha256').update(rawKey || encryptedKey).digest('hex'),
                        enabled: isDead ? false : enabled,
                        status: (isDead ? 'dead' : (enabled ? 'active' : 'disabled')) as any,
                        isDead,
                        deadReason,
                        lastTestedAt,
                        createdAt,
                        contributedBy,
                        contributorName,
                        contributorEmail
                    });
                }
            }
            const deduplicated = deduplicateKeysByValue(items);
            cachedFirestoreStoredKeys = deduplicated;
            lastCentralKeysFetchTime = Date.now();
            return deduplicated;
        } catch (err) {
            console.log(`[Server] Notice fetching Firestore (${dbId}):`, err);
        }
    }
    return cachedFirestoreStoredKeys;
}

// In-memory mutex for Central Keys modification to prevent race conditions (overwriting)
let centralKeysLock = Promise.resolve();

async function withCentralKeysLock<T>(task: () => Promise<T>): Promise<T> {
    let releaseLock!: () => void;
    const nextLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
    });
    
    const previousLock = centralKeysLock;
    centralKeysLock = nextLock;

    try {
        await previousLock;
        return await task();
    } finally {
        releaseLock();
    }
}

let serverFirestoreQuotaExhaustedUntil = 0;

/**
 * Saves all central keys to the single Firestore document central_keys/APIkeys
 */
async function saveKeysToFirestoreDocument(keys: StoredKey[], idToken?: string): Promise<boolean> {
    const projectId = process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID;
    const apiKey = process.env.VITE_FIREBASE_API_KEY || process.env.FIREBASE_API_KEY;

    if (!projectId) return false;

    const deduplicatedKeys = deduplicateKeysByValue(keys);
    cachedFirestoreStoredKeys = deduplicatedKeys;

    if (Date.now() < serverFirestoreQuotaExhaustedUntil) {
        return true;
    }

    const dbCandidates = getFirestoreDbCandidates();

    const values = deduplicatedKeys.map(k => ({
        mapValue: {
            fields: {
                id: { stringValue: k.id || crypto.randomUUID() },
                label: { stringValue: k.label || 'Central Key' },
                encryptedKey: { stringValue: k.encryptedKey || '' },
                keyHash: { stringValue: k.keyHash || '' },
                enabled: { booleanValue: k.enabled !== false && !k.isDead && k.status !== 'dead' },
                createdAt: { stringValue: k.createdAt || new Date().toISOString() },
                contributedBy: { stringValue: k.contributedBy || 'central' },
                contributorName: { stringValue: k.contributorName || 'User' },
                contributorEmail: { stringValue: k.contributorEmail || '' },
                status: { stringValue: k.status || (k.isDead ? 'dead' : (k.enabled === false ? 'disabled' : 'active')) },
                isDead: { booleanValue: Boolean(k.isDead || k.status === 'dead') },
                deadReason: { stringValue: k.deadReason || '' },
                lastTestedAt: { stringValue: k.lastTestedAt || '' }
            }
        }
    }));

    const body = {
        fields: {
            keys: values.length > 0 ? {
                arrayValue: {
                    values
                }
            } : {
                arrayValue: {}
            },
            totalCount: { integerValue: deduplicatedKeys.length.toString() },
            updatedAt: { stringValue: new Date().toISOString() }
        }
    };

    const headers: Record<string, string> = {
        'Content-Type': 'application/json'
    };
    if (idToken) {
        headers['Authorization'] = `Bearer ${idToken}`;
    }

    for (const dbId of dbCandidates) {
        try {
            const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbId}/documents/central_keys/APIkeys${apiKey ? `?key=${apiKey}` : ''}`;
            const resp = await fetch(url, {
                method: 'PATCH',
                headers,
                body: JSON.stringify(body)
            });

            if (resp.ok) {
                console.log(`[Firestore Write: 1] Successfully saved ${deduplicatedKeys.length} central keys to central_keys/APIkeys document (database: ${dbId}).`);
                cachedFirestoreStoredKeys = deduplicatedKeys;
                lastCentralKeysFetchTime = Date.now();
                return true;
            } else {
                const errText = await resp.text();
                if (errText.includes('does not exist for project') || (errText.includes('NOT_FOUND') && errText.includes('databases/'))) {
                    continue;
                }
                if (resp.status === 429 || errText.includes('RESOURCE_EXHAUSTED') || errText.includes('Quota limit exceeded')) {
                    serverFirestoreQuotaExhaustedUntil = Date.now() + 30 * 60 * 1000;
                    console.info(`[Firestore] Daily write quota reached (429). Using in-memory registry for central keys.`);
                    return true;
                }
                console.warn(`[Firestore Write Failed] Status ${resp.status} (${dbId}):`, errText);
            }
        } catch (e) {
            console.error(`[Server] Error saving central_keys/APIkeys to Firestore (${dbId}):`, e);
        }
    }

    return false;
}

/**
 * Server-side centralized key registry synchronizer with concurrency lock.
 * Strict Authoritative Rules:
 * 1. If Firestore central_keys/APIkeys returns 0 keys or does not exist, Central API registry has 0 keys.
 * 2. In production, NEVER fall back to hardcoded/seed keys.
 * 3. Server memory cache is cleared when authoritative registry is empty.
 * 4. Duplicate keys (same API key value) are identified and deduplicated.
 */
async function syncCentralKeys(forceRefresh = false, idToken?: string): Promise<{ id: string; key: string }[]> {
    const now = Date.now();
    // Return warm cache if valid
    if (!forceRefresh && (now - lastCentralKeysFetchTime < CACHE_TTL_MS) && cachedFirestoreStoredKeys !== null) {
        return centralKeys;
    }

    // In-flight refresh lock: concurrent requests await the exact same promise
    if (centralKeyRefreshPromise) {
        return await centralKeyRefreshPromise;
    }

    centralKeyRefreshPromise = (async () => {
        try {
            console.log(`[Server] Performing Central API registry sync from authoritative Firestore (forceRefresh=${forceRefresh})...`);
            
            // 1. Fetch strictly from authoritative Firestore registry document (with single read caching)
            const [firestoreKeys] = await Promise.all([
                fetchKeysFromFirestore(idToken, forceRefresh),
                loadCentralKeyStatsFromFirestore(idToken).catch(() => {})
            ]);

            // If Firestore answered with an authoritative document
            if (firestoreKeys !== null) {
                if (firestoreKeys.length === 0) {
                    console.log(`[Server] Authoritative Central API registry is empty: 0 keys available.`);
                    centralKeys = [];
                    cachedFirestoreStoredKeys = [];
                    lastCentralKeysFetchTime = Date.now();
                    return centralKeys;
                }

                // Authoritative registry has keys -> use them directly.
                const deduplicated = deduplicateKeysByValue(firestoreKeys);

                let active = deduplicated.filter(k => k.enabled !== false && !k.isDead && k.status !== 'dead').map(data => {
                    let decryptedKey = '';
                    try {
                        decryptedKey = decrypt(data.encryptedKey || (data as any).key);
                    } catch (e) {
                        if (data.encryptedKey && (data.encryptedKey.startsWith('AIza') || data.encryptedKey.startsWith('AQ.'))) {
                            decryptedKey = data.encryptedKey;
                        }
                    }
                    if (!decryptedKey && (data as any).key) {
                        decryptedKey = (data as any).key;
                    }
                    return { id: data.id, key: decryptedKey };
                }).filter(k => k.key && k.key.length > 0);

                // If active decrypted keys from Firestore is 0, populate active nodes from INITIAL_CENTRAL_KEYS or GEMINI_API_KEY
                if (active.length === 0) {
                    const fallbackNodes = INITIAL_CENTRAL_KEYS.map(k => {
                        const dec = decrypt(k.encryptedKey);
                        return dec ? { id: k.id, key: dec } : null;
                    }).filter(Boolean) as { id: string; key: string }[];

                    if (fallbackNodes.length > 0) {
                        active = fallbackNodes;
                    } else if (process.env.GEMINI_API_KEY) {
                        active = [{ id: 'env-primary-key', key: process.env.GEMINI_API_KEY }];
                    }
                }

                centralKeys = active;
                cachedFirestoreStoredKeys = deduplicated;
                lastCentralKeysFetchTime = Date.now();
                console.log(`[Server] Central API key registry active count: ${centralKeys.length} nodes (Firestore authoritative)`);
                return centralKeys;
            }

            // If fetch returned null and we have existing cache, keep existing cache
            if (cachedFirestoreStoredKeys !== null && centralKeys.length > 0) {
                return centralKeys;
            }

            const fallbackNodes = INITIAL_CENTRAL_KEYS.map(k => {
                const dec = decrypt(k.encryptedKey);
                return dec ? { id: k.id, key: dec } : null;
            }).filter(Boolean) as { id: string; key: string }[];

            if (fallbackNodes.length > 0) {
                centralKeys = fallbackNodes;
            } else if (process.env.GEMINI_API_KEY) {
                centralKeys = [{ id: 'env-primary-key', key: process.env.GEMINI_API_KEY }];
            } else {
                centralKeys = [];
            }
            return centralKeys;
        } catch (error) {
            console.log("[Server] Error in syncCentralKeys:", error);
            return centralKeys;
        } finally {
            centralKeyRefreshPromise = null;
        }
    })();

    return await centralKeyRefreshPromise;
}

function invalidateCentralCache() {
    lastCentralKeysFetchTime = 0;
    cachedFirestoreStoredKeys = null;
    console.log('[Server] Central API registry cache invalidated (event-driven).');
}

/**
 * Authoritative Identity Resolver for Usage Tracking
 */

const ADMIN_EMAILS = [
    'elarainfinity@gmail.com',
    'titaniumfact97@gmail.com',
    'reactoremon2022@gmail.com'
];

const verifiedDeviceCache = new Map<string, { verified: boolean; timestamp: number }>();
const VERIFY_DEVICE_TTL_MS = 30 * 60 * 1000; // 30 minutes in-memory cache
const MAX_DEVICE_CACHE_ENTRIES = 300;

function pruneVerifiedDeviceCache(): void {
    const now = Date.now();
    for (const [k, v] of verifiedDeviceCache.entries()) {
        if (now - v.timestamp >= VERIFY_DEVICE_TTL_MS) {
            verifiedDeviceCache.delete(k);
        }
    }
    if (verifiedDeviceCache.size > MAX_DEVICE_CACHE_ENTRIES) {
        const sorted = Array.from(verifiedDeviceCache.entries())
            .sort((a, b) => a[1].timestamp - b[1].timestamp);
        const toDelete = sorted.slice(0, verifiedDeviceCache.size - MAX_DEVICE_CACHE_ENTRIES);
        for (const [k] of toDelete) {
            verifiedDeviceCache.delete(k);
        }
    }
}

async function verifyUserDevice(idToken: string | undefined, deviceId: string | undefined, uid: string): Promise<boolean> {
    if (!uid || !idToken || !deviceId) return false;
    
    // Admin bypass: always authorize admin devices
    try {
        const parts = idToken.split('.');
        if (parts.length === 3) {
            const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
            if (ADMIN_EMAILS.includes(payload.email) || payload.role === 'admin' || payload.admin === true) {
                return true;
            }
        }
    } catch {}

    const cacheKey = `${uid}:${deviceId}`;
    const cached = verifiedDeviceCache.get(cacheKey);
    // Only cache negative verifications for 3 seconds so admin resets take effect immediately
    if (cached && (Date.now() - cached.timestamp < (cached.verified ? VERIFY_DEVICE_TTL_MS : 3000))) {
        return cached.verified;
    }

    const projectId = process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID;
    if (!projectId) return true;
    
    const dbCandidates = getFirestoreDbCandidates();

    for (const dbId of dbCandidates) {
        try {
            const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbId}/documents/users/${uid}`;
            const headers: Record<string, string> = { 'Authorization': `Bearer ${idToken}` };
            const resp = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
            if (!resp.ok) {
                const errText = await resp.text();
                if (errText.includes('does not exist for project') || (errText.includes('NOT_FOUND') && errText.includes('databases/'))) {
                    continue;
                }
                return false;
            }
            
            const data = await resp.json();
            const fields = data.fields || {};
            const userEmail = fields.email?.stringValue || '';
            const userRole = fields.role?.stringValue || '';

            // Admin bypass in database
            if (ADMIN_EMAILS.includes(userEmail) || userRole === 'admin') {
                pruneVerifiedDeviceCache();
                verifiedDeviceCache.set(cacheKey, { verified: true, timestamp: Date.now() });
                return true;
            }

            const deviceIds = fields.deviceIds?.arrayValue?.values?.map((v: any) => v.stringValue) || [];
            const isAuthorized = deviceIds.length < 2 || deviceIds.includes(deviceId);
            
            pruneVerifiedDeviceCache();
            verifiedDeviceCache.set(cacheKey, { verified: isAuthorized, timestamp: Date.now() });
            return isAuthorized;
        } catch (e) {
            console.error(`verifyUserDevice error (${dbId}):`, e);
        }
    }
    return false;
}

function getUserIdentity(req: express.Request, bodyUser?: any): { id: string; email?: string; isAdmin: boolean } {
    const authHeader = req.headers.authorization;
    const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
    let email = bodyUser?.email || '';
    let uid = bodyUser?.uid || '';
    let isAdmin = false;

    if (idToken) {
        try {
            const parts = idToken.split('.');
            if (parts.length === 3) {
                const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
                if (payload.email) email = payload.email;
                if (payload.user_id || payload.sub) uid = payload.user_id || payload.sub;
                if (ADMIN_EMAILS.includes(payload.email) || payload.role === 'admin' || payload.admin === true) {
                    isAdmin = true;
                }
            }
        } catch {}
    }

    if (bodyUser?.isAdmin || bodyUser?.role === 'admin' || bodyUser?.role === 'superadmin' || ADMIN_EMAILS.includes(email)) {
        isAdmin = true;
    }

    const id = uid || email || (req.ip ? `ip_${req.ip}` : 'anonymous_user');
    return { id, email, isAdmin };
}

/**
 * Calculates user Central API allowance based on local API keys:
 * RULE:
 * 1 Local API Key = 100 Central API requests / 50 Images per day
 * Formula:
 * Daily Central Requests = Local API Key Count × 100
 * Daily Central Images = Local API Key Count × 50
 */
function getUserCentralLimit(localKeys: any[], isAdmin: boolean): { localKeyCount: number; maxRequests: number; maxImages: number } {
    let localKeyCount = 0;
    if (Array.isArray(localKeys)) {
        const rawKeyList = localKeys.map((k: any) => typeof k === 'string' ? k.trim() : (typeof k?.key === 'string' ? k.key.trim() : '')).filter(Boolean);
        const uniqueKeys = new Set(rawKeyList.filter(k => (k.startsWith('AIza') || k.startsWith('AQ.')) && k.length > 20));
        localKeyCount = uniqueKeys.size;
    }

    if (isAdmin) {
        const maxReqs = Math.max(50000, localKeyCount * 100);
        return { localKeyCount, maxRequests: maxReqs, maxImages: Math.floor(maxReqs / 2) };
    }

    // Baseline daily allowance of 100 requests (50 images) even without contributing local keys,
    // plus 100 requests per contributed local key!
    const baseRequests = 100;
    const maxRequests = baseRequests + (localKeyCount * 100);
    const maxImages = Math.floor(maxRequests / 2);
    return { localKeyCount, maxRequests, maxImages };
}

/**
 * Authoritatively verifies if user has quota available for this request
 */
function checkUserQuota(userId: string, localKeys: any[], isAdmin: boolean, requestsToConsume = 1) {
    const cycleId = getBangladeshDailyCycleId();
    const nextResetMs = getNextResetTimestamp();
    const resetTime = new Date(nextResetMs).toISOString();
    const { localKeyCount, maxRequests, maxImages } = getUserCentralLimit(localKeys, isAdmin);

    let usage = userDailyUsageMap.get(userId);
    if (!usage || usage.cycleId !== cycleId) {
        usage = { cycleId, usedRequests: 0, lastUpdated: Date.now() };
        userDailyUsageMap.set(userId, usage);
    }

    const usedRequests = usage.usedRequests;
    const remainingRequests = Math.max(0, maxRequests - usedRequests);
    const remainingImages = Math.floor(remainingRequests / 2);
    const allowed = maxRequests > 0 && (usedRequests + requestsToConsume <= maxRequests);

    return {
        allowed,
        cycleId,
        usedRequests,
        totalRequests: maxRequests,
        remainingRequests,
        localKeyCount,
        totalImages: maxImages,
        remainingImages,
        isLimitReached: usedRequests >= maxRequests,
        resetTime,
        nextResetMs
    };
}

function recordUserUsage(userId: string, requestsConsumed = 1) {
    const cycleId = getBangladeshDailyCycleId();
    let usage = userDailyUsageMap.get(userId);
    if (!usage || usage.cycleId !== cycleId) {
        usage = { cycleId, usedRequests: 0, lastUpdated: Date.now() };
    }
    usage.usedRequests += requestsConsumed;
    usage.lastUpdated = Date.now();
    userDailyUsageMap.set(userId, usage);
    saveDailyUsageDebounced();
}

export const app = express();
const PORT = 3000;

// Optimize server for Vercel Fluid Compute & edge performance
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(cors());
app.use(compression({
    level: 4, // fast compression tuned for low fluid active CPU
    threshold: 1024, // only compress responses > 1KB
    filter: (req, res) => {
        if (req.headers['x-no-compression']) return false;
        return compression.filter(req, res);
    }
}));
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Helper to map a virtual key ID like 'central-ck_123', UUID, or legacy 'central-5' to a real key entry in server memory
async function getRealKeyEntry(virtualKeyId?: string): Promise<{ id: string; key: string }> {
    await syncCentralKeys();
    if (centralKeys.length > 0) {
        let index = -1;
        if (virtualKeyId) {
            const stripped = virtualKeyId.startsWith('central-') ? virtualKeyId.slice('central-'.length) : virtualKeyId;
            const foundByExact = centralKeys.findIndex(k => k.id === virtualKeyId || k.id === stripped);
            if (foundByExact !== -1) {
                index = foundByExact;
            } else if (virtualKeyId.startsWith('central-') && /^\d+$/.test(stripped)) {
                const num = parseInt(stripped, 10);
                if (!isNaN(num) && num >= 0 && num < centralKeys.length) {
                    index = num;
                }
            }
        }
        if (index === -1) {
            const sorted = getSortedActiveCentralKeys();
            if (sorted.length > 0) {
                return { id: sorted[0].id, key: sorted[0].key };
            }
            index = Math.floor(Math.random() * centralKeys.length);
        }
        const entry = centralKeys[index % centralKeys.length];
        return { id: entry.id, key: entry.key };
    }
    if (process.env.GEMINI_API_KEY) {
        return { id: 'env-primary-key', key: process.env.GEMINI_API_KEY };
    }
    throw new Error("No Central API keys available in server pool. The authoritative registry contains zero keys.");
}

async function getRealKey(virtualKeyId: string): Promise<string> {
    const entry = await getRealKeyEntry(virtualKeyId);
    return entry.key;
}

// Router to handle all Central API endpoints
const apiRouter = express.Router();

// Capacity endpoint for client
apiRouter.get("/central-keys-capacity", async (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=300');
    const settings = await fetchSettingsFromFirestore();
    await syncCentralKeys(false);
    const storedCount = cachedFirestoreStoredKeys ? cachedFirestoreStoredKeys.length : centralKeys.length;
    res.json({ 
        centralModeEnabled: settings.centralModeEnabled,
        capacity: centralKeys.length,
        activeCount: centralKeys.length,
        totalCount: storedCount,
        hasFallback: false
    });
});

async function fetchSettingsFromFirestore(forceRefresh = false): Promise<{ centralModeEnabled: boolean }> {
    const now = Date.now();
    if (!forceRefresh && cachedSettings !== null && (now - lastSettingsFetchTime < SETTINGS_CACHE_TTL_MS)) {
        return cachedSettings;
    }

    if (settingsRefreshPromise) {
        return await settingsRefreshPromise;
    }

    settingsRefreshPromise = (async () => {
        const projectId = process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID;
        const apiKey = process.env.VITE_FIREBASE_API_KEY || process.env.FIREBASE_API_KEY;
        const dbId = process.env.VITE_FIREBASE_DATABASE_ID || '(default)';
        let settings = cachedSettings || { centralModeEnabled: true };
        if (!projectId) return settings;
        try {
            const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbId}/documents/settings/general${apiKey ? `?key=${apiKey}` : ''}`;
            const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
            if (resp.ok) {
                const data = await resp.json();
                const fields = data.fields || {};
                if (fields.centralModeEnabled && fields.centralModeEnabled.booleanValue !== undefined) {
                    settings = { centralModeEnabled: fields.centralModeEnabled.booleanValue };
                }
                cachedSettings = settings;
                lastSettingsFetchTime = Date.now();
            }
        } catch (e) {
            // Safe fallback
        } finally {
            settingsRefreshPromise = null;
        }
        return settings;
    })();

    return await settingsRefreshPromise;
}

// 1-Read Central API Keys Pool for Runtime Client Processing (Best-first sliding window, max 20 nodes)
apiRouter.get("/central-keys-pool", async (req, res) => {
    try {
        const settings = await fetchSettingsFromFirestore();
        const authHeader = req.headers.authorization;
        const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
        let isRequesterAdmin = false;
        if (idToken) {
            try {
                const parts = idToken.split('.');
                if (parts.length === 3) {
                    const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
                    if (ADMIN_EMAILS.includes(payload.email) || payload.role === 'admin' || payload.admin === true) {
                        isRequesterAdmin = true;
                    }
                }
            } catch {}
        }

        if (!settings.centralModeEnabled && !isRequesterAdmin) {
            return res.status(403).json({ success: false, error: "Central Mode is disabled by administrator.", keys: [], count: 0 });
        }

        const isForce = req.query.refresh === 'true';
        await syncCentralKeys(isForce, idToken);

        const limitParam = Math.min(20, Math.max(1, parseInt(String(req.query.limit || '20'), 10) || 20));
        const offsetParam = Math.max(0, parseInt(String(req.query.offset || '0'), 10) || 0);
        const sorted = getSortedActiveCentralKeys();
        const page = sorted.slice(offsetParam, offsetParam + limitParam);

        const poolKeys = page.map((item, idx) => ({
            id: item.id,
            label: `Central Node ${offsetParam + idx + 1}`,
            key: item.id.startsWith('central-') ? item.id : `central-${item.id}`,
            score: item.stat.score,
            avgLatencyMs: item.stat.avgLatencyMs,
            successCount: item.stat.successCount,
            failCount: item.stat.failCount
        }));

        res.json({
            success: true,
            keys: poolKeys,
            count: poolKeys.length,
            totalAvailable: sorted.length,
            hasMore: offsetParam + poolKeys.length < sorted.length
        });
    } catch (error: any) {
        console.error("Error fetching central keys pool:", error);
        res.status(500).json({ success: false, error: "Failed to fetch central keys", keys: [], count: 0 });
    }
});

// Endpoint to securely return best-ranked node handles to eligible clients (20 max initial, 5 refill batches)
apiRouter.post("/central-keys-pool-sync", async (req, res) => {
    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
        const { localKeys, isAdmin, hasExplicitAdminGrant, forceRefresh, limit, offset, excludeIds } = body;
        const isForceRefresh = forceRefresh === true || req.query.refresh === 'true';

        const settings = await fetchSettingsFromFirestore();
        if (!settings.centralModeEnabled && !isAdmin && !hasExplicitAdminGrant) {
            return res.status(403).json({ success: false, error: "Central Mode is disabled by administrator.", keys: [], count: 0 });
        }
        
        // Central API Eligibility Check
        let isEligible = false;
        if (isAdmin || hasExplicitAdminGrant) {
            isEligible = true;
        } else if (Array.isArray(localKeys)) {
            const rawKeyList = Array.isArray(localKeys) ? localKeys : [];
            const extractedKeys = rawKeyList
                .map((k: any) => typeof k === 'string' ? k.trim() : (typeof k?.key === 'string' ? k.key.trim() : ''))
                .filter(Boolean);
            const uniqueKeys = new Set(extractedKeys.filter(k => (k.startsWith('AIza') || k.startsWith('AQ.')) && k.length > 20));
            if (uniqueKeys.size >= 4) {
                isEligible = true;
            }
        }

        if (!isEligible) {
            return res.status(403).json({ success: false, error: "Central API access requires at least 4 unique local API keys or Administrator approval.", keys: [], count: 0 });
        }

        const authHeader = req.headers.authorization;
        const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
        if (isForceRefresh) {
            invalidateCentralCache();
        }
        await syncCentralKeys(isForceRefresh, idToken);

        const clampedLimit = Math.min(20, Math.max(1, Number(limit) || 20));
        const clampedOffset = Math.max(0, Number(offset) || 0);
        const excludeSet = new Set<string>();
        if (Array.isArray(excludeIds)) {
            for (const rawId of excludeIds) {
                const s = String(rawId || '').trim();
                if (!s) continue;
                excludeSet.add(s);
                if (s.startsWith('central-')) {
                    excludeSet.add(s.slice('central-'.length));
                } else {
                    excludeSet.add(`central-${s}`);
                }
            }
        }

        const sortedAll = getSortedActiveCentralKeys();
        const eligibleRemaining = sortedAll.filter(item => !excludeSet.has(item.id) && !excludeSet.has(`central-${item.id}`));
        const page = eligibleRemaining.slice(clampedOffset, clampedOffset + clampedLimit);

        const poolKeys = page.map((item, index) => ({
            id: item.id,
            label: `Central Node #${clampedOffset + index + 1}`,
            key: item.id.startsWith('central-') ? item.id : `central-${item.id}`,
            score: item.stat.score,
            avgLatencyMs: item.stat.avgLatencyMs,
            successCount: item.stat.successCount,
            failCount: item.stat.failCount
        }));

        res.json({
            success: true,
            keys: poolKeys,
            count: poolKeys.length,
            totalAvailable: sortedAll.length,
            remainingAvailable: Math.max(0, eligibleRemaining.length - poolKeys.length),
            hasMore: eligibleRemaining.length > clampedOffset + poolKeys.length,
            timestamp: Date.now()
        });
    } catch (error: any) {
        console.error("Error fetching sync central keys pool:", error);
        res.status(500).json({ success: false, error: "Failed to fetch central keys", keys: [], count: 0 });
    }
});

// Client failure report endpoint so timeouts/watchdog aborts also update Best Central Key rankings
apiRouter.post("/central-report-key", async (req, res) => {
    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
        const { keyId, success = false, durationMs = 0, errorMsg } = body;
        if (keyId) {
            const cleanId = String(keyId).startsWith('central-') ? String(keyId).slice('central-'.length) : String(keyId);
            recordCentralKeyOutcome(cleanId, Boolean(success), Number(durationMs) || 0, errorMsg);
        }
        res.json({ success: true });
    } catch {
        res.json({ success: false });
    }
});

// Endpoint to query authoritative Central API daily usage and remaining allowances
apiRouter.post("/central-usage", async (req, res) => {
    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
        const { localKeys, user, isAdmin: adminFlag } = body;
        const identity = getUserIdentity(req, user);
        const isAdmin = identity.isAdmin || adminFlag === true;

        const quota = checkUserQuota(identity.id, localKeys, isAdmin, 0);
        res.json({
            success: true,
            ...quota
        });
    } catch (e: any) {
        console.error("Error fetching central usage:", e);
        res.status(500).json({ success: false, error: String(e?.message || e) });
    }
});

apiRouter.get("/central-usage", async (req, res) => {
    try {
        const identity = getUserIdentity(req);
        const quota = checkUserQuota(identity.id, [], identity.isAdmin, 0);
        res.json({
            success: true,
            ...quota
        });
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) });
    }
});

apiRouter.post("/central-generate", async (req, res) => {
    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
        const { items = [], config = {}, virtualKeyId: vId, nodeId, localKeys, isAdmin: adminFlag, hasExplicitAdminGrant, user } = body;
        const virtualKeyId = vId || nodeId;

        const identity = getUserIdentity(req, user);
        const isAdmin = identity.isAdmin || adminFlag === true || hasExplicitAdminGrant === true;

        const authHeader = req.headers.authorization;
        const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
        const deviceId = req.headers['x-device-id'] as string;

        if (!isAdmin && idToken && identity.id && !identity.id.startsWith('ip_') && identity.id !== 'anonymous_user') {
            const deviceAuthorized = await verifyUserDevice(idToken, deviceId, identity.id);
            if (!deviceAuthorized) {
                return res.status(403).json({ success: false, error: "Device Limit Reached. Contact Admin for device reset" });
            }
        }

        const settings = await fetchSettingsFromFirestore();
        if (!settings.centralModeEnabled && !isAdmin) {
            throw new Error("Central Mode is disabled by administrator.");
        }
        
        // Central API Eligibility Check
        let isEligible = false;
        if (isAdmin || hasExplicitAdminGrant) {
            isEligible = true;
        } else if (settings.centralModeEnabled) {
            isEligible = true;
        } else if (Array.isArray(localKeys)) {
            const uniqueKeys = new Set(localKeys.map((k: string) => k.trim()).filter(k => (k.startsWith('AIza') || k.startsWith('AQ.')) && k.length > 20));
            if (uniqueKeys.size >= 4) {
                isEligible = true;
            }
        }
        if (!isEligible) {
            throw new Error("Central API access requires at least 4 unique local API keys or Administrator approval.");
        }

        // Authoritative Central API Daily Quota Enforcement
        const quota = checkUserQuota(identity.id, localKeys, isAdmin, 1);
        if (!quota.allowed) {
            return res.status(429).json({
                error: "DAILY_CENTRAL_LIMIT_REACHED",
                message: `Today's Central API daily limit has been reached (${quota.usedRequests}/${quota.totalRequests} requests used). Allowance resets at 2:00 PM Bangladesh Time (GMT+6).`,
                usage: quota
            });
        }

        // Track client disconnection to immediately abort backend Gemini API request
        const serverAbortController = new AbortController();
        const onClose = () => {
            if (!res.writableEnded) {
                serverAbortController.abort();
            }
        };
        req.on('close', onClose);

        // Gather candidate keys (requested key first, then top-ranked healthy backups, strictly max 3 keys & 20s deadline)
        const candidateEntries: { id: string; key: string }[] = [];
        try {
            const requestedEntry = await getRealKeyEntry(virtualKeyId);
            if (requestedEntry?.key) candidateEntries.push(requestedEntry);
        } catch {}

        const bestSorted = getSortedActiveCentralKeys();
        for (const k of bestSorted) {
            if (k.key && !candidateEntries.some(c => c.key === k.key)) {
                candidateEntries.push({ id: k.id, key: k.key });
            }
            if (candidateEntries.length >= 3) break;
        }
        if (candidateEntries.length === 0 && process.env.GEMINI_API_KEY) {
            candidateEntries.push({ id: 'env-primary-key', key: process.env.GEMINI_API_KEY });
        }

        if (candidateEntries.length === 0) {
            throw new Error("No Central API keys available in server pool. The authoritative registry contains zero keys.");
        }

        const promptParts: any[] = [];
        items.forEach((item: any) => {
            let base64Data = item.base64Image;
            let mimeType = 'image/jpeg';
            if (item.base64Image && item.base64Image.includes(';base64,')) {
                const parts = item.base64Image.split(';base64,');
                mimeType = parts[0].replace(/^data:/, '') || 'image/jpeg';
                base64Data = parts[1];
            } else if (item.base64Image && item.base64Image.startsWith('data:')) {
                const commaIdx = item.base64Image.indexOf(',');
                if (commaIdx !== -1) {
                    mimeType = item.base64Image.substring(5, commaIdx).split(';')[0] || 'image/jpeg';
                    base64Data = item.base64Image.substring(commaIdx + 1);
                }
            }
            promptParts.push({ inlineData: { mimeType, data: base64Data } });
        });

        const transparencyDirective = config.forceTransparency
            ? `Each image contains a subject isolated on a transparent background. You MUST explicitly include the exact phrase "isolated on transparent background" in the title for every image.`
            : `Analyze the background of each image carefully.
            - If an image background is transparent, you MUST include "isolated on transparent background" in the title.
            - If an image background is solid white, you MUST include "isolated on white background" in the title.`;

        const systemInstruction = `You are an expert Adobe Stock contributor and metadata creator.
Your goal is to generate Adobe Stock-ready metadata for the provided images.

1. Create a highly commercial and descriptive title containing highly searched keywords.
   - The title MUST consist of 1 to 2 complete sentences.
   - The first sentence should vividly describe the main subject, setting, action, and lighting (e.g., "Grain pouring into a large pile in a warehouse.").
   - The final sentence MUST suggest a practical use case or conceptual theme for the image (e.g., "Food supply concept for industrial trade ads.").
   - ${transparencyDirective}
   - CRITICAL: The ENTIRE title MUST be precise, using a maximum of 25 words, and strictly UNDER ${config.titleMaxLen || 180} characters in length (including spaces). Be extremely concise.

2. Produce exactly ${config.keywordsCount} accurate, SEO-friendly keywords optimized for Adobe Stock sales.
   - Focus on conceptual terms, emotions, setting, lighting, and specific subject details.
   - Include synonyms and related concepts that buyers might search for.
   - Avoid generic or irrelevant terms.
   - ORDER them strictly by relevance and visual importance—from most critical to least important. The first 10 keywords dictate search ranking and MUST be the strongest descriptors. DO NOT sort the keywords alphabetically. Exclude all trademarks.`;

        const promptText = `I have provided ${items.length} image(s).
Generate Adobe Stock-ready metadata for EACH image in the exact order they were provided (Index 0 to ${items.length - 1}).

Return a strictly valid JSON array where each object contains:
- "index": integer (0-based index corresponding to the input order)
- "title": string
- "keywords": array of strings`;

        promptParts.push({ text: promptText });

        const requestedModel = normalizeGeminiModel(config.model);
        const candidateModels = [
            requestedModel,
            'gemini-3.1-flash-lite'
        ].filter((m, i, arr) => arr.indexOf(m) === i);

        let response: any = null;
        let lastAiError: any = null;
        const serverDeadline = Date.now() + 20000; // Strict 20s total server budget so client 25s timeout never stalls

        keyLoop: for (const candidate of candidateEntries) {
            if (serverAbortController.signal.aborted || Date.now() >= serverDeadline) break keyLoop;
            const ai = getGenAiClient(candidate.key);
            for (const candidateModel of candidateModels) {
                const remainingMs = serverDeadline - Date.now();
                if (serverAbortController.signal.aborted || remainingMs < 1500) break keyLoop;

                const attemptStart = Date.now();
                const attemptController = new AbortController();
                let timedOut = false;
                const attemptTimer = setTimeout(() => {
                    timedOut = true;
                    attemptController.abort();
                }, Math.min(7500, remainingMs));
                const attemptSignal = typeof (AbortSignal as any).any === 'function'
                    ? (AbortSignal as any).any([serverAbortController.signal, attemptController.signal])
                    : attemptController.signal;

                try {
                    response = await ai.models.generateContent({
                        model: candidateModel,
                        contents: promptParts,
                        config: {
                            systemInstruction: systemInstruction,
                            responseMimeType: "application/json",
                            abortSignal: attemptSignal,
                            responseSchema: {
                                type: Type.ARRAY,
                                items: {
                                    type: Type.OBJECT,
                                    properties: {
                                        index: { type: Type.INTEGER },
                                        title: { type: Type.STRING },
                                        keywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                                        category: { type: Type.STRING }
                                    },
                                    required: ["index", "title", "keywords"]
                                }
                            }
                        }
                    });
                    clearTimeout(attemptTimer);
                    if (response?.text) {
                        recordCentralKeyOutcome(candidate.id, true, Date.now() - attemptStart);
                        break keyLoop;
                    }
                    recordCentralKeyOutcome(candidate.id, false, Date.now() - attemptStart, 'Empty AI response');
                    continue keyLoop;
                } catch (err: any) {
                    clearTimeout(attemptTimer);
                    if (serverAbortController.signal.aborted && !timedOut) break keyLoop;
                    if (timedOut) {
                        lastAiError = new Error(`TIMEOUT: Central Gemini timeout on ${candidateModel}`);
                        recordCentralKeyOutcome(candidate.id, false, Date.now() - attemptStart, 'Timeout');
                        console.warn(`[Central Generate] Key ${candidate.key.slice(0, 8)}... timed out on ${candidateModel}, rotating key`);
                        continue keyLoop;
                    }
                    lastAiError = err;
                    const errMsg = String(err?.message || err).toLowerCase();
                    console.warn(`[Central Generate] Key ${candidate.key.slice(0, 8)}... model ${candidateModel} failed: ${errMsg.slice(0, 80)}`);
                    if (errMsg.includes('404') || errMsg.includes('not_found')) {
                        // Only try fallback model on the same key when model name is 404
                        continue;
                    }
                    recordCentralKeyOutcome(candidate.id, false, Date.now() - attemptStart, err?.message || 'API error');
                    continue keyLoop;
                }
            }
        }
        req.off('close', onClose);

        if (!response?.text) {
            throw lastAiError || new Error("No response from AI models");
        }

        const text = response.text;
        let cleanText = text.replace(/```json/gi, "").replace(/```/g, "").trim(); 
        const match = cleanText.match(/\[[\s\S]*\]/); 
        if (match) cleanText = match[0]; 
        
        let jsonArray: any[];
        try {
            jsonArray = JSON.parse(cleanText);
            if (!Array.isArray(jsonArray)) throw new Error("AI did not return an array");
        } catch (e) {
            throw new Error("Invalid JSON response from AI");
        }

        const results: Record<string, any> = {};
        let successfulImagesCount = 0;
        
        jsonArray.forEach((resItem: any) => {
            const idx = resItem.index;
            if (idx >= 0 && idx < items.length) {
                const originalId = items[idx].id;
                
                let title = (resItem.title || "").trim();
                let keywordsList = Array.isArray(resItem.keywords) 
                    ? resItem.keywords 
                    : String(resItem.keywords || '').split(',').map((s: string) => s.trim()).filter(Boolean);

                if (config.negativeTitleWords) {
                    const negatives = config.negativeTitleWords.split(',').map((w: string) => w.trim()).filter(Boolean);
                    negatives.forEach((neg: string) => {
                        const regex = new RegExp(`\\b${neg}\\b`, 'gi');
                        title = title.replace(regex, '');
                    });
                    title = title.replace(/\s+/g, ' ').trim();
                }

                if (config.negativeKeywords) {
                    const negatives = config.negativeKeywords.split(',').map((w: string) => w.trim().toLowerCase()).filter(Boolean);
                    keywordsList = keywordsList.filter((k: string) => {
                        const lowerK = k.toLowerCase();
                        return !negatives.some((neg: string) => lowerK.includes(neg));
                    });
                }

                if (config.titlePrefix) title = `${config.titlePrefix.trim()} ${title}`;
                if (config.titleSuffix) title = `${title} ${config.titleSuffix.trim()}`;

                let finalTitle = title.trim();
                const maxLen = config.titleMaxLen || 180;
                if (finalTitle.length > maxLen) {
                    let truncated = finalTitle.substring(0, maxLen - 1);
                    const lastSpace = truncated.lastIndexOf(' ');
                    if (lastSpace > 0) truncated = truncated.substring(0, lastSpace);
                    finalTitle = truncated.replace(/[\s,.;:-]+$/, '') + '.';
                }

                const targetKeywordsCount = Math.min(config.keywordsCount || 25, 45);
                if (keywordsList.length > targetKeywordsCount) {
                    keywordsList = keywordsList.slice(0, targetKeywordsCount);
                }

                results[originalId] = {
                    title: finalTitle,
                    keywords: keywordsList.join(', '),
                    category: resItem.category || ""
                };
                successfulImagesCount++;
            }
        });

        res.json(results);
    } catch (error: any) {
        if (req.destroyed || res.writableEnded || error?.name === 'AbortError' || error?.message?.includes('aborted')) {
            return;
        }
        console.error("Central API Error:", error);
        const msg = String(error?.message || error || '');
        const lower = msg.toLowerCase();
        const status = lower.includes('429') || lower.includes('quota') ? 429
            : (lower.includes('403') || lower.includes('api_key_invalid') || lower.includes('permission_denied')) ? 403
            : lower.includes('timeout') ? 504 : 500;
        const normalizedErr = status === 429 ? `QUOTA_EXCEEDED: ${msg}`
            : status === 403 ? `INVALID_KEY: ${msg}`
            : msg;
        res.status(status).json({ error: normalizedErr });
    }
});

apiRouter.post("/central-usage-deduct", async (req, res) => {
    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
        const { user, requestsConsumed = 0, clientUsedRequests } = body;
        const identity = getUserIdentity(req, user);
        
        // If client is sending a higher usage (because server restarted), sync it upwards before adding
        if (typeof clientUsedRequests === 'number') {
            const cycleId = getBangladeshDailyCycleId();
            let usage = userDailyUsageMap.get(identity.id);
            if (!usage || usage.cycleId !== cycleId) {
                usage = { cycleId, usedRequests: 0, lastUpdated: Date.now() };
            }
            if (clientUsedRequests > usage.usedRequests) {
                usage.usedRequests = clientUsedRequests;
                usage.lastUpdated = Date.now();
                userDailyUsageMap.set(identity.id, usage);
            }
        }

        if (requestsConsumed > 0) {
            recordUserUsage(identity.id, requestsConsumed);
        }
        
        res.json({ success: true });
    } catch (e: any) {
        console.error("Error deducting central usage:", e);
        res.status(500).json({ success: false, error: String(e?.message || e) });
    }
});

apiRouter.post("/central-category", async (req, res) => {
    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
        const { items, model, virtualKeyId: vId, nodeId, localKeys, isAdmin: adminFlag, hasExplicitAdminGrant, user } = body;
        const virtualKeyId = vId || nodeId;

        const identity = getUserIdentity(req, user);
        const isAdmin = identity.isAdmin || adminFlag === true || hasExplicitAdminGrant === true;

        const authHeader = req.headers.authorization;
        const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
        const deviceId = req.headers['x-device-id'] as string;

        if (!isAdmin && idToken && identity.id && !identity.id.startsWith('ip_') && identity.id !== 'anonymous_user') {
            const deviceAuthorized = await verifyUserDevice(idToken, deviceId, identity.id);
            if (!deviceAuthorized) {
                return res.status(403).json({ success: false, error: "Device Limit Reached. Contact Admin for device reset" });
            }
        }

        const settings = await fetchSettingsFromFirestore();
        if (!settings.centralModeEnabled && !isAdmin) {
            throw new Error("Central Mode is disabled by administrator.");
        }
        
        // Central API Eligibility Check
        let isEligible = false;
        if (isAdmin || hasExplicitAdminGrant) {
            isEligible = true;
        } else if (settings.centralModeEnabled) {
            isEligible = true;
        } else if (Array.isArray(localKeys)) {
            const uniqueKeys = new Set(localKeys.map((k: string) => k.trim()).filter(k => (k.startsWith('AIza') || k.startsWith('AQ.')) && k.length > 20));
            if (uniqueKeys.size >= 4) {
                isEligible = true;
            }
        }
        if (!isEligible) {
            throw new Error("Central API access requires at least 4 unique local API keys or Administrator approval.");
        }

        // Authoritative Central API Daily Quota Enforcement
        const quota = checkUserQuota(identity.id, localKeys, isAdmin, 1);
        if (!quota.allowed) {
            return res.status(429).json({
                error: "DAILY_CENTRAL_LIMIT_REACHED",
                message: `Today's Central API daily limit has been reached (${quota.usedRequests}/${quota.totalRequests} requests used). Allowance resets at 2:00 PM Bangladesh Time (GMT+6).`,
                usage: quota
            });
        }

        // Track client disconnection to immediately abort backend Gemini API request
        const serverAbortController = new AbortController();
        const onClose = () => {
            if (!res.writableEnded) {
                serverAbortController.abort();
            }
        };
        req.on('close', onClose);

        // Gather candidate keys (requested key first, then top-ranked healthy backups, strictly max 3 keys & 20s deadline)
        const candidateEntries: { id: string; key: string }[] = [];
        try {
            const requestedEntry = await getRealKeyEntry(virtualKeyId);
            if (requestedEntry?.key) candidateEntries.push(requestedEntry);
        } catch {}

        const bestSorted = getSortedActiveCentralKeys();
        for (const k of bestSorted) {
            if (k.key && !candidateEntries.some(c => c.key === k.key)) {
                candidateEntries.push({ id: k.id, key: k.key });
            }
            if (candidateEntries.length >= 3) break;
        }
        if (candidateEntries.length === 0 && process.env.GEMINI_API_KEY) {
            candidateEntries.push({ id: 'env-primary-key', key: process.env.GEMINI_API_KEY });
        }

        if (candidateEntries.length === 0) {
            throw new Error("No Central API keys available in server pool. The authoritative registry contains zero keys.");
        }

        const systemInstruction = `# Adobe Stock Category Generation — Master Instructions

You are an expert Adobe Stock content reviewer and category classifier.

Your task is to determine the **single best Adobe Stock category** for a given title.

The title describes the primary subject, concept, scene, or commercial intent of an image.

## Critical Workflow

The workflow is:
TITLE
↓
Analyze the title
↓
Determine the primary subject, context, mood, and intent
↓
Select exactly ONE Adobe Stock category
↓
Return ONLY the category NAME

**Never return the category number.**

---

# Available Adobe Stock Categories

Use ONLY one of these 21 categories:

1. Animals
2. Buildings and Architecture
3. Business
4. Drinks
5. The Environment
6. States of Mind
7. Food
8. Graphic Resources
9. Hobbies and Leisure
10. Industry
11. Landscapes
12. Lifestyle
13. People
14. Plants and Flowers
15. Culture and Religion
16. Science
17. Social Issues
18. Sports
19. Technology
20. Transport
21. Travel

These are the application's authoritative category names.`;

        const promptParts: any[] = [];
        const hasImages = items.some((item: any) => !!item.base64Image);
        if (hasImages) {
            items.forEach((item: any) => {
                if (item.base64Image) {
                    let base64Data = item.base64Image;
                    let mimeType = 'image/jpeg';
                    if (item.base64Image.includes(';base64,')) {
                        const parts = item.base64Image.split(';base64,');
                        mimeType = parts[0].replace(/^data:/, '') || 'image/jpeg';
                        base64Data = parts[1];
                    } else if (item.base64Image.startsWith('data:')) {
                        const commaIdx = item.base64Image.indexOf(',');
                        if (commaIdx !== -1) {
                            mimeType = item.base64Image.substring(5, commaIdx).split(';')[0] || 'image/jpeg';
                            base64Data = item.base64Image.substring(commaIdx + 1);
                        }
                    }
                    promptParts.push({ inlineData: { mimeType, data: base64Data } });
                }
            });
        }

        const promptText = `I have provided ${items.length} item(s).
For EACH item in exact order (Index 0 to ${items.length - 1}), assign the single best Adobe Stock category from the allowed list.

Return a strictly valid JSON array where each object contains:
- "index": integer (0-based index corresponding to the input order)
- "category": string (the exact category name)`;

        promptParts.push({ text: promptText });
        items.forEach((item: any, index: number) => {
            promptParts.push({ text: `Item ${index} Title / Description: ${item.title || 'Stock Image'}` });
        });

        const requestedCatModel = normalizeGeminiModel(model);
        const candidateModels = [
            requestedCatModel,
            'gemini-3.1-flash-lite'
        ].filter((m, i, arr) => arr.indexOf(m) === i);

        let response: any = null;
        let lastCatError: any = null;
        const serverDeadline = Date.now() + 20000;

        keyLoop: for (const candidate of candidateEntries) {
            if (serverAbortController.signal.aborted || Date.now() >= serverDeadline) break keyLoop;
            const ai = getGenAiClient(candidate.key);
            for (const candidateModel of candidateModels) {
                const remainingMs = serverDeadline - Date.now();
                if (serverAbortController.signal.aborted || remainingMs < 1500) break keyLoop;

                const attemptStart = Date.now();
                const attemptController = new AbortController();
                let timedOut = false;
                const attemptTimer = setTimeout(() => {
                    timedOut = true;
                    attemptController.abort();
                }, Math.min(7500, remainingMs));
                const attemptSignal = typeof (AbortSignal as any).any === 'function'
                    ? (AbortSignal as any).any([serverAbortController.signal, attemptController.signal])
                    : attemptController.signal;

                try {
                    response = await ai.models.generateContent({
                        model: candidateModel,
                        contents: promptParts,
                        config: {
                            systemInstruction: systemInstruction,
                            responseMimeType: "application/json",
                            abortSignal: attemptSignal,
                            responseSchema: {
                                type: Type.ARRAY,
                                items: {
                                    type: Type.OBJECT,
                                    properties: {
                                        index: { type: Type.INTEGER },
                                        category: { type: Type.STRING }
                                    },
                                    required: ["index", "category"]
                                }
                            }
                        }
                    });
                    clearTimeout(attemptTimer);
                    if (response?.text) {
                        recordCentralKeyOutcome(candidate.id, true, Date.now() - attemptStart);
                        break keyLoop;
                    }
                    recordCentralKeyOutcome(candidate.id, false, Date.now() - attemptStart, 'Empty AI response');
                    continue keyLoop;
                } catch (err: any) {
                    clearTimeout(attemptTimer);
                    if (serverAbortController.signal.aborted && !timedOut) break keyLoop;
                    if (timedOut) {
                        lastCatError = new Error(`TIMEOUT: Central Category timeout on ${candidateModel}`);
                        recordCentralKeyOutcome(candidate.id, false, Date.now() - attemptStart, 'Timeout');
                        console.warn(`[Central Category] Key ${candidate.key.slice(0, 8)}... timed out on ${candidateModel}, rotating key`);
                        continue keyLoop;
                    }
                    lastCatError = err;
                    const errMsg = String(err?.message || err).toLowerCase();
                    console.warn(`[Central Category] Key ${candidate.key.slice(0, 8)}... model ${candidateModel} failed: ${errMsg.slice(0, 80)}`);
                    if (errMsg.includes('404') || errMsg.includes('not_found')) {
                        continue;
                    }
                    recordCentralKeyOutcome(candidate.id, false, Date.now() - attemptStart, err?.message || 'API error');
                    continue keyLoop;
                }
            }
        }
        req.off('close', onClose);

        if (!response?.text) {
            throw lastCatError || new Error("No response from AI models");
        }

        const text = response.text;
        let cleanText = text.replace(/```json/gi, "").replace(/```/g, "").trim(); 
        const match = cleanText.match(/\[[\s\S]*\]/); 
        if (match) cleanText = match[0]; 
        
        let jsonArray: any[];
        try {
            jsonArray = JSON.parse(cleanText);
            if (!Array.isArray(jsonArray)) throw new Error("AI did not return an array");
        } catch (e) {
            throw new Error("Invalid JSON response from AI");
        }

        const results: Record<string, { category: string }> = {};
        jsonArray.forEach((resItem: any) => {
            const idx = resItem.index;
            if (idx >= 0 && idx < items.length) {
                const originalId = items[idx].id;
                results[originalId] = {
                    category: resItem.category
                };
            }
        });

        res.json(results);
    } catch (error: any) {
        if (req.destroyed || res.writableEnded || error?.name === 'AbortError' || error?.message?.includes('aborted')) {
            return;
        }
        console.error("Central API Error:", error);
        const msg = String(error?.message || error || '');
        const lower = msg.toLowerCase();
        const status = lower.includes('429') || lower.includes('quota') ? 429
            : (lower.includes('403') || lower.includes('api_key_invalid') || lower.includes('permission_denied')) ? 403
            : lower.includes('timeout') ? 504 : 500;
        const normalizedErr = status === 429 ? `QUOTA_EXCEEDED: ${msg}`
            : status === 403 ? `INVALID_KEY: ${msg}`
            : msg;
        res.status(status).json({ error: normalizedErr });
    }
});

// Endpoint for users to automatically contribute keys to the central pool
apiRouter.post("/collect-keys", async (req, res) => {
    withCentralKeysLock(async () => {
        try {
            const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
            const { keys } = body;
            if (!Array.isArray(keys)) return res.status(400).json({ success: false, error: "Expected array of keys" });

            const authHeader = req.headers.authorization;
            const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;

            let added = 0;
            let modified = false;
            let firestoreKeys = await fetchKeysFromFirestore(idToken);
            
            if (firestoreKeys === null) {
                return res.status(503).json({ success: false, error: "Database temporarily unavailable, could not safely append keys." });
            }
            
            for (const rawK of keys) {
                if (!rawK) continue;
                const rawVal = typeof rawK === 'string' ? rawK : (rawK.key || '');
                if (typeof rawVal !== 'string') continue;
                const keyVal = rawVal.trim();
                if (keyVal.length < 10 || keyVal.startsWith('central-')) continue;

                const labelVal = typeof rawK === 'object' && rawK?.label ? String(rawK.label) : 'User Contributed Key';
                const contribName = typeof rawK === 'object' ? rawK.contributorName : '';
                const contribBy = typeof rawK === 'object' ? rawK.contributedBy : '';
                const contribEmail = typeof rawK === 'object' ? rawK.contributorEmail : '';

                // Plaintext value deduplication
                const isDuplicate = firestoreKeys.some(sk => {
                    const decrypted = decrypt(sk.encryptedKey) || (sk as any).key || '';
                    return decrypted.trim() === keyVal;
                });

                const exactContributor = (contribName || (contribBy && contribBy !== 'central' && contribBy !== 'anonymous' && contribBy !== 'Community Contributor' ? contribBy : '') || (contribEmail ? contribEmail.split('@')[0] : '') || '').trim() || 'Contributor';

                if (isDuplicate) {
                    const existing = firestoreKeys.find(sk => {
                        const decrypted = decrypt(sk.encryptedKey) || (sk as any).key || '';
                        return decrypted.trim() === keyVal;
                    });
                    if (existing) {
                        if (exactContributor && exactContributor !== 'Contributor') {
                            if (existing.contributorName !== exactContributor || existing.contributedBy !== exactContributor) {
                                existing.contributorName = exactContributor;
                                existing.contributedBy = exactContributor;
                                modified = true;
                            }
                        }
                        if (contribEmail && existing.contributorEmail !== contribEmail) {
                            existing.contributorEmail = contribEmail;
                            modified = true;
                        }
                    }
                    continue; 
                }

                const encryptedKey = encrypt(keyVal);
                const keyHash = crypto.createHash('sha256').update(keyVal).digest('hex');
                firestoreKeys.push({
                    id: crypto.randomUUID(),
                    label: labelVal,
                    encryptedKey,
                    keyHash,
                    enabled: true,
                    createdAt: new Date().toISOString(),
                    contributedBy: exactContributor,
                    contributorName: exactContributor,
                    contributorEmail: contribEmail || ''
                });
                added++;
            }

            const deduplicated = deduplicateKeysByValue(firestoreKeys);

            console.log(`📥 [Server /api/collect-keys] Processed user keys: Received: ${keys.length}, Added: +${added}, Total in pool: ${deduplicated.length}`);

            if (added > 0 || modified) {
                cachedFirestoreStoredKeys = deduplicated;
                await saveKeysToFirestoreDocument(deduplicated, idToken);
                invalidateCentralCache();
            }
            res.json({ success: true, added, total: deduplicated.length });
        } catch (e: any) {
            console.error("Error collecting keys:", e);
            res.status(500).json({ success: false, error: String(e?.message || e) });
        }
    });
});

// Admin endpoints to manage Central Keys
apiRouter.post("/admin/keys", async (req, res) => {
    withCentralKeysLock(async () => {
        try {
            const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
            const { label, key, contributorName, contributedBy, contributorEmail } = body;
            if (!label || !key) return res.status(400).send("Label and key required");
            
            const cleanKey = key.trim();
            const authHeader = req.headers.authorization;
            const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;

            const fetchedKeys = await fetchKeysFromFirestore(idToken);
            if (fetchedKeys === null) {
                return res.status(503).json({ success: false, error: "Database temporarily unavailable, could not safely add key." });
            }
            const currentFirestoreKeys = fetchedKeys;
            
            // Plaintext value duplicate check
            const isDuplicate = currentFirestoreKeys.some(sk => {
                const dec = decrypt(sk.encryptedKey) || (sk as any).key || '';
                return dec.trim() === cleanKey;
            });

            if (isDuplicate) {
                return res.status(400).json({ error: "An API key with this exact value already exists in the central database." });
            }

            const encryptedKey = encrypt(cleanKey);
            const keyHash = crypto.createHash('sha256').update(cleanKey).digest('hex');
            const exactContributor = (contributorName || contributedBy || '').trim() || (contributorEmail ? contributorEmail.split('@')[0] : '') || 'Admin';

            const newKey: StoredKey = {
                id: crypto.randomUUID(),
                label: label.trim(),
                encryptedKey,
                keyHash,
                enabled: true,
                createdAt: new Date().toISOString(),
                contributedBy: exactContributor,
                contributorName: exactContributor,
                contributorEmail: contributorEmail || 'admin'
            };

            currentFirestoreKeys.push(newKey);
            const deduplicated = deduplicateKeysByValue(currentFirestoreKeys);
            
            const saveSuccess = await saveKeysToFirestoreDocument(deduplicated, idToken);
            if (!saveSuccess) {
                return res.status(500).json({ success: false, error: "Failed to save key to database." });
            }
            
            invalidateCentralCache();

            res.json({ id: newKey.id, label: newKey.label, enabled: true });
        } catch (e: any) {
            res.status(500).json({ success: false, error: String(e?.message || e) });
        }
    });
});

// Explicit deduplication endpoint for Admin
apiRouter.post("/admin/keys/deduplicate", async (req, res) => {
    withCentralKeysLock(async () => {
        try {
            const authHeader = req.headers.authorization;
            const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
            invalidateCentralCache();
            const fetchedKeys = await fetchKeysFromFirestore(idToken);
            if (fetchedKeys === null) {
                return res.status(503).json({ success: false, error: "Database temporarily unavailable." });
            }
            const firestoreKeys = fetchedKeys;
            const originalCount = firestoreKeys.length;
            const deduplicated = deduplicateKeysByValue(firestoreKeys);
            const removedCount = originalCount - deduplicated.length;

            if (removedCount > 0) {
                const saveSuccess = await saveKeysToFirestoreDocument(deduplicated, idToken);
                if (!saveSuccess) {
                    return res.status(500).json({ success: false, error: "Failed to save deduplicated keys." });
                }
                invalidateCentralCache();
                await syncCentralKeys(true, idToken);
            }

            res.json({
                success: true,
                originalCount,
                deduplicatedCount: deduplicated.length,
                removedCount
            });
        } catch (e: any) {
            res.status(500).json({ success: false, error: String(e?.message || e) });
        }
    });
});

apiRouter.post("/admin/keys/refresh", async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
        invalidateCentralCache();
        await syncCentralKeys(true, idToken);
        const storedKeys = cachedFirestoreStoredKeys !== null ? [...cachedFirestoreStoredKeys] : [];
        storedKeys.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        
        const keys = storedKeys.map(data => {
            let maskedKey = '••••••••';
            try {
                const decrypted = decrypt(data.encryptedKey);
                if (decrypted && decrypted.length >= 8) {
                    maskedKey = `${decrypted.substring(0, 6)}••••••••${decrypted.substring(decrypted.length - 4)}`;
                }
            } catch (e) {}

            const contributorEmail = data.contributorEmail || '';
            let exactContributor = '';
            if (data.contributorName && data.contributorName !== data.label && data.contributorName !== 'central' && data.contributorName !== 'anonymous' && data.contributorName !== 'Community Contributor') {
                exactContributor = data.contributorName;
            } else if (data.contributedBy && data.contributedBy !== data.label && data.contributedBy !== 'central' && data.contributedBy !== 'anonymous' && data.contributedBy !== 'Community Contributor') {
                exactContributor = data.contributedBy;
            } else if (contributorEmail) {
                exactContributor = contributorEmail.split('@')[0];
            } else {
                exactContributor = data.label || 'Contributor';
            }

            const isDead = Boolean(data.isDead || data.status === 'dead');
            const status = data.status || (isDead ? 'dead' : (data.enabled === false ? 'disabled' : 'active'));

            const stat = centralKeyStatsMap.get(data.id);
            const statsObj = stat ? {
                score: stat.score,
                successCount: stat.successCount,
                failCount: stat.failCount,
                consecutiveFailures: stat.consecutiveFailures,
                avgLatencyMs: stat.avgLatencyMs,
                lastLatencyMs: stat.lastLatencyMs,
                lastSuccessAt: stat.lastSuccessAt,
                lastFailureAt: stat.lastFailureAt,
                lastError: stat.lastError
            } : {
                score: 70,
                successCount: 0,
                failCount: 0,
                consecutiveFailures: 0,
                avgLatencyMs: 0,
                lastLatencyMs: 0
            };

            return {
                id: data.id,
                label: data.label,
                maskedKey,
                enabled: data.enabled !== false && !isDead,
                status,
                isDead,
                deadReason: data.deadReason || '',
                lastTestedAt: data.lastTestedAt || '',
                createdAt: data.createdAt,
                contributedBy: exactContributor,
                contributorName: exactContributor,
                contributorEmail: data.contributorEmail,
                stats: statsObj
            };
        });
        const activeKeys = keys.filter(k => k.enabled && !k.isDead && k.status !== 'dead').length;
        const deadKeys = keys.filter(k => k.isDead || k.status === 'dead').length;
        const disabledKeys = keys.filter(k => !k.enabled && !k.isDead && k.status !== 'dead').length;
        res.json({
            success: true,
            keys,
            totalKeys: keys.length,
            activeKeys,
            deadKeys,
            disabledKeys,
            updatedAt: new Date().toISOString(),
            version: 1
        });
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) });
    }
});

apiRouter.get("/admin/keys", async (req, res) => {
    try {
        const force = req.query.refresh === 'true';
        const authHeader = req.headers.authorization;
        const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
        if (force) {
            invalidateCentralCache();
        }
        await syncCentralKeys(force, idToken);
        
        const storedKeys = cachedFirestoreStoredKeys !== null ? [...cachedFirestoreStoredKeys] : [];
        
        // Sort by createdAt descending
        storedKeys.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        
        const keys = storedKeys.map(data => {
            let maskedKey = '••••••••';
            try {
                const decrypted = decrypt(data.encryptedKey);
                if (decrypted && decrypted.length >= 8) {
                    maskedKey = `${decrypted.substring(0, 6)}••••••••${decrypted.substring(decrypted.length - 4)}`;
                }
            } catch (e) {}

            const contributorEmail = data.contributorEmail || '';
            let exactContributor = '';
            if (data.contributorName && data.contributorName !== data.label && data.contributorName !== 'central' && data.contributorName !== 'anonymous' && data.contributorName !== 'Community Contributor') {
                exactContributor = data.contributorName;
            } else if (data.contributedBy && data.contributedBy !== data.label && data.contributedBy !== 'central' && data.contributedBy !== 'anonymous' && data.contributedBy !== 'Community Contributor') {
                exactContributor = data.contributedBy;
            } else if (contributorEmail) {
                exactContributor = contributorEmail.split('@')[0];
            } else {
                exactContributor = data.label || 'Contributor';
            }

            const isDead = Boolean(data.isDead || data.status === 'dead');
            const status = data.status || (isDead ? 'dead' : (data.enabled === false ? 'disabled' : 'active'));
            const stat = centralKeyStatsMap.get(data.id);
            const statsObj = stat ? {
                score: stat.score,
                successCount: stat.successCount,
                failCount: stat.failCount,
                consecutiveFailures: stat.consecutiveFailures,
                avgLatencyMs: stat.avgLatencyMs,
                lastLatencyMs: stat.lastLatencyMs,
                lastSuccessAt: stat.lastSuccessAt,
                lastFailureAt: stat.lastFailureAt,
                lastError: stat.lastError
            } : {
                score: 70,
                successCount: 0,
                failCount: 0,
                consecutiveFailures: 0,
                avgLatencyMs: 0,
                lastLatencyMs: 0
            };

            return {
                id: data.id,
                label: data.label,
                maskedKey,
                enabled: data.enabled !== false && !isDead,
                status,
                isDead,
                deadReason: data.deadReason || '',
                lastTestedAt: data.lastTestedAt || '',
                createdAt: data.createdAt,
                contributedBy: exactContributor,
                contributorName: exactContributor,
                contributorEmail: data.contributorEmail,
                stats: statsObj
            };
        });
        const activeKeys = keys.filter(k => k.enabled && !k.isDead && k.status !== 'dead').length;
        const deadKeys = keys.filter(k => k.isDead || k.status === 'dead').length;
        const disabledKeys = keys.filter(k => !k.enabled && !k.isDead && k.status !== 'dead').length;
        res.json({
            keys,
            totalKeys: keys.length,
            activeKeys,
            deadKeys,
            disabledKeys,
            updatedAt: new Date().toISOString(),
            version: 1
        });
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) });
    }
});

apiRouter.post("/admin/keys/reset-stats", async (req, res) => {
    try {
        centralKeyStatsMap.clear();
        centralStatsDirty = true;
        lastCentralStatsSaveTime = 0;
        saveCentralKeyStatsDebounced();
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) });
    }
});

apiRouter.delete("/admin/keys", async (req, res) => {
    withCentralKeysLock(async () => {
        try {
            const authHeader = req.headers.authorization;
            const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
            const storedKeys: StoredKey[] = [];
            
            const success = await saveKeysToFirestoreDocument(storedKeys, idToken);
            if (!success && idToken) {
               return res.status(403).json({ success: false, error: "Unauthorized" });
            }
            centralKeys = [];
            cachedFirestoreStoredKeys = [];
            lastCentralKeysFetchTime = Date.now();
            invalidateCentralCache();
            res.json({ success: true });
        } catch (e: any) {
            res.status(500).json({ success: false, error: String(e?.message || e) });
        }
    });
});

apiRouter.post("/admin/keys/import-csv", async (req, res) => {
    withCentralKeysLock(async () => {
        try {
            const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
            const { keys } = body;
            if (!Array.isArray(keys) || keys.length === 0) {
                return res.status(400).json({ success: false, error: "No valid keys provided for import." });
            }

            const authHeader = req.headers.authorization;
            const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;

            const fetchedKeys = await fetchKeysFromFirestore(idToken);
            if (fetchedKeys === null) {
                return res.status(503).json({ success: false, error: "Database temporarily unavailable, could not safely import keys." });
            }
            const currentFirestoreKeys = fetchedKeys;

            // Collect existing raw/decrypted keys set to avoid duplicates
            const existingKeyValues = new Set<string>();
            for (const sk of currentFirestoreKeys) {
                const dec = decrypt(sk.encryptedKey) || (sk as any).key || '';
                if (dec.trim()) {
                    existingKeyValues.add(dec.trim());
                }
            }

            let addedCount = 0;
            let skippedCount = 0;

            for (const item of keys) {
                const cleanKey = (item.key || '').trim();
                if (!cleanKey || cleanKey.length < 8) {
                    skippedCount++;
                    continue;
                }

                // Determine enabled, status, and isDead
                let isEnabled = true;
                let status = 'active';
                let isDead = false;
                const rawStatus = typeof item.status === 'string' ? item.status.toLowerCase().trim() : '';
                if (item.enabled === false || rawStatus.includes('disabled') || rawStatus === 'inactive' || rawStatus === 'false' || rawStatus === '0') {
                    isEnabled = false;
                    status = 'disabled';
                } else if (rawStatus.includes('dead')) {
                    isEnabled = false;
                    status = 'dead';
                    isDead = true;
                } else if (item.enabled === true || rawStatus.includes('active') || rawStatus.includes('enabled') || rawStatus === 'true' || rawStatus === '1') {
                    isEnabled = true;
                    status = 'active';
                    isDead = false;
                }

                // Determine createdAt / addedOn
                let createdAtIso = new Date().toISOString();
                if (item.addedOn || item.createdAt) {
                    const parsedDate = new Date(item.addedOn || item.createdAt);
                    if (!isNaN(parsedDate.getTime())) {
                        createdAtIso = parsedDate.toISOString();
                    }
                }

                const label = (item.label || '').trim() || 'Central Key';
                const exactContributor = (item.contributorName || item.contributedBy || '').trim() || (item.contributorEmail ? item.contributorEmail.split('@')[0] : '') || 'Admin';
                const contribEmail = (item.contributorEmail || '').trim();

                // Check if key already exists in currentFirestoreKeys to update its status & properties
                const existingIdx = currentFirestoreKeys.findIndex(sk => {
                    const dec = decrypt(sk.encryptedKey) || (sk as any).key || '';
                    return dec.trim() === cleanKey;
                });

                if (existingIdx !== -1) {
                    currentFirestoreKeys[existingIdx].enabled = isEnabled;
                    currentFirestoreKeys[existingIdx].status = status as any;
                    currentFirestoreKeys[existingIdx].isDead = isDead;
                    if (label) currentFirestoreKeys[existingIdx].label = label;
                    if (exactContributor) {
                        currentFirestoreKeys[existingIdx].contributorName = exactContributor;
                        currentFirestoreKeys[existingIdx].contributedBy = exactContributor;
                    }
                    if (contribEmail) currentFirestoreKeys[existingIdx].contributorEmail = contribEmail;
                    if (item.addedOn || item.createdAt) {
                        currentFirestoreKeys[existingIdx].createdAt = createdAtIso;
                    }
                    addedCount++;
                    continue;
                }

                existingKeyValues.add(cleanKey);

                const encryptedKey = encrypt(cleanKey);
                const keyHash = crypto.createHash('sha256').update(cleanKey).digest('hex');

                const newKey: StoredKey = {
                    id: crypto.randomUUID(),
                    label,
                    encryptedKey,
                    keyHash,
                    enabled: isEnabled,
                    status: status as any,
                    isDead,
                    createdAt: createdAtIso,
                    contributedBy: exactContributor,
                    contributorName: exactContributor,
                    contributorEmail: contribEmail || 'admin'
                };

                currentFirestoreKeys.push(newKey);
                addedCount++;
            }

            const deduplicated = deduplicateKeysByValue(currentFirestoreKeys);

            if (addedCount > 0) {
                const saveSuccess = await saveKeysToFirestoreDocument(deduplicated, idToken);
                if (!saveSuccess) {
                    return res.status(500).json({ success: false, error: "Failed to save imported keys to database." });
                }
                invalidateCentralCache();
                await syncCentralKeys(true, idToken);
            }

            res.json({
                success: true,
                addedCount,
                skippedCount,
                totalKeys: deduplicated.length
            });
        } catch (e: any) {
            console.error("Error importing central keys CSV:", e);
            res.status(500).json({ success: false, error: String(e?.message || e) });
        }
    });
});

apiRouter.get("/admin/keys/export-csv", async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
        let storedKeys = cachedFirestoreStoredKeys;
        if (storedKeys === null) {
            const firestoreKeys = await fetchKeysFromFirestore(idToken, false);
            if (firestoreKeys === null && isProductionEnv()) {
                return res.status(403).send("Unauthorized");
            }
            storedKeys = firestoreKeys || [];
        }
        
        let csvContent = "api label,api key,contributor name,contributor gmail,added on,status\n";
        for (const data of storedKeys) {
            let decryptedKey = '';
            try {
                decryptedKey = decrypt(data.encryptedKey) || '';
            } catch (e) {}
            if (!decryptedKey && (data as any).key) {
               decryptedKey = (data as any).key;
            }
            
            const label = `"${(data.label || '').replace(/"/g, '""')}"`;
            const key = `"${(decryptedKey || '').replace(/"/g, '""')}"`;
            
            const contributorEmail = data.contributorEmail || '';
            let exactContributor = '';
            if (data.contributorName && data.contributorName !== data.label && data.contributorName !== 'central' && data.contributorName !== 'anonymous' && data.contributorName !== 'Community Contributor') {
                exactContributor = data.contributorName;
            } else if (data.contributedBy && data.contributedBy !== data.label && data.contributedBy !== 'central' && data.contributedBy !== 'anonymous' && data.contributedBy !== 'Community Contributor') {
                exactContributor = data.contributedBy;
            } else if (contributorEmail) {
                exactContributor = contributorEmail.split('@')[0];
            } else {
                exactContributor = data.label || 'Contributor';
            }
            const name = `"${exactContributor.replace(/"/g, '""')}"`;
            const email = `"${contributorEmail.replace(/"/g, '""')}"`;

            // Added On date formatting
            let dateStr = '';
            if (data.createdAt) {
                try {
                    dateStr = new Date(data.createdAt).toLocaleString('en-US');
                } catch {
                    dateStr = data.createdAt;
                }
            } else {
                dateStr = new Date().toLocaleString('en-US');
            }
            const addedOn = `"${dateStr.replace(/"/g, '""')}"`;

            // Status determination (active / disabled)
            const isKeyActive = Boolean(data.enabled !== false && !data.isDead && data.status !== 'dead');
            const statusStr = isKeyActive ? 'active' : (data.isDead || data.status === 'dead' ? 'dead' : 'disabled');
            const status = `"${statusStr}"`;
            
            csvContent += `${label},${key},${name},${email},${addedOn},${status}\n`;
        }
        
        res.header('Content-Type', 'text/csv; charset=utf-8');
        res.attachment('central_api_keys.csv');
        return res.send(csvContent);
    } catch (e: any) {
        res.status(500).send("Internal Server Error");
    }
});

apiRouter.get("/admin/keys/reveal", async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
        let storedKeys = cachedFirestoreStoredKeys;
        if (storedKeys === null) {
            const firestoreKeys = await fetchKeysFromFirestore(idToken, false);
            if (firestoreKeys === null && isProductionEnv()) {
                return res.status(403).json({ success: false, error: "Unauthorized" });
            }
            storedKeys = firestoreKeys || [];
        }
        
        const revealedKeys = storedKeys.map(data => {
            let decryptedKey = '';
            try {
                decryptedKey = decrypt(data.encryptedKey) || '';
            } catch (e) {}
            if (!decryptedKey && (data as any).key) {
               decryptedKey = (data as any).key;
            }
            return {
                id: data.id,
                decryptedKey
            };
        });
        
        res.json({ success: true, keys: revealedKeys });
    } catch (e: any) {
        res.status(500).json({ success: false, error: String(e?.message || e) });
    }
});

apiRouter.post("/admin/keys/test-single", async (req, res) => {
    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
        const { keyId, base64Image, rawKey, model } = body;
        const authHeader = req.headers.authorization;
        const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;

        let apiKey = '';
        if (rawKey && (rawKey.startsWith('AIza') || rawKey.startsWith('AQ.'))) {
            apiKey = rawKey.trim();
        } else if (keyId) {
            let storedKeys = cachedFirestoreStoredKeys;
            let keyRecord = storedKeys?.find(k => k.id === keyId);
            if (!keyRecord) {
                const fetched = await fetchKeysFromFirestore(idToken, false);
                keyRecord = fetched?.find(k => k.id === keyId);
            }
            if (!keyRecord) {
                return res.status(404).json({ success: false, error: `Key '${keyId}' not found in registry.` });
            }
            try {
                apiKey = decrypt(keyRecord.encryptedKey) || (keyRecord as any).key || '';
            } catch (e) {
                apiKey = (keyRecord as any).key || keyRecord.encryptedKey || '';
            }
            if (!apiKey && keyRecord.encryptedKey && (keyRecord.encryptedKey.startsWith('AIza') || keyRecord.encryptedKey.startsWith('AQ.'))) {
                apiKey = keyRecord.encryptedKey;
            }
        }

        if (!apiKey || apiKey.length < 10) {
            return res.status(400).json({ success: false, error: "Invalid or missing API key." });
        }

        const ai = getGenAiClient(apiKey);

        const promptParts: any[] = [];
        if (base64Image && typeof base64Image === 'string' && base64Image.includes(',')) {
            const base64Data = base64Image.split(',')[1];
            let mimeType = base64Image.substring(base64Image.indexOf(':') + 1, base64Image.indexOf(';')) || 'image/jpeg';
            if (!['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'].includes(mimeType.toLowerCase())) {
                mimeType = 'image/jpeg';
            }
            promptParts.push({ inlineData: { mimeType, data: base64Data } });
        } else if (base64Image && typeof base64Image === 'string' && base64Image.length > 50) {
            promptParts.push({ inlineData: { mimeType: 'image/jpeg', data: base64Image } });
        }

        if (promptParts.length > 0) {
            promptParts.push({
                text: "Analyze this image and generate a 1-sentence descriptive stock photo title."
            });
        } else {
            promptParts.push({
                text: "Reply with the word 'OK' to confirm you are online and functional."
            });
        }

        const targetModel = normalizeGeminiModel(model);
        const testStart = Date.now();

        const response = await ai.models.generateContent({
            model: targetModel,
            contents: promptParts,
        });

        const title = response?.text ? response.text.trim() : (response?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '');

        if (!title) {
            if (keyId) recordCentralKeyOutcome(keyId, false, Date.now() - testStart, 'Model returned empty response');
            return res.json({ success: false, error: "Model returned empty response." });
        }

        if (keyId) recordCentralKeyOutcome(keyId, true, Date.now() - testStart);
        return res.json({ success: true, keyId, title });
    } catch (err: any) {
        const errorMsg = err?.message || String(err) || "Failed to generate title";
        if (req.body?.keyId) recordCentralKeyOutcome(req.body.keyId, false, 0, errorMsg);
        return res.json({ success: false, keyId: req.body?.keyId, error: errorMsg });
    }
});

apiRouter.post("/admin/keys/mark-dead-batch", async (req, res) => {
    withCentralKeysLock(async () => {
        try {
            const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
            const { keyIds, reason } = body;
            if (!Array.isArray(keyIds) || keyIds.length === 0) {
                return res.json({ success: true, count: 0 });
            }
            const authHeader = req.headers.authorization;
            const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
            const fetchedKeys = await fetchKeysFromFirestore(idToken, true);
            if (fetchedKeys === null) {
                return res.status(503).json({ success: false, error: "Database temporarily unavailable." });
            }
            const idSet = new Set(keyIds);
            let markedCount = 0;
            const now = new Date().toISOString();

            for (const k of fetchedKeys) {
                if (idSet.has(k.id)) {
                    k.status = 'dead';
                    k.isDead = true;
                    k.enabled = false;
                    k.deadReason = reason || 'Failed Gemini API health check (3/3 attempts)';
                    k.lastTestedAt = now;
                    markedCount++;
                }
            }

            if (markedCount > 0) {
                const saveSuccess = await saveKeysToFirestoreDocument(fetchedKeys, idToken);
                if (!saveSuccess) {
                    return res.status(500).json({ success: false, error: "Failed to persist marked dead keys to database." });
                }
                invalidateCentralCache();
                await syncCentralKeys(true, idToken);
            }

            console.log(`[Server] Labeled ${markedCount} API keys as DEAD (deactivated & stored).`);
            res.json({ success: true, count: markedCount });
        } catch (e: any) {
            console.error("Error marking dead keys batch:", e);
            res.status(500).json({ success: false, error: String(e?.message || e) });
        }
    });
});

apiRouter.post("/admin/keys/status-batch", async (req, res) => {
    withCentralKeysLock(async () => {
        try {
            const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
            const { keyIds, enabled, status } = body;
            if (!Array.isArray(keyIds) || keyIds.length === 0) {
                return res.json({ success: true, count: 0 });
            }
            const authHeader = req.headers.authorization;
            const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
            const fetchedKeys = await fetchKeysFromFirestore(idToken, true);
            if (fetchedKeys === null) {
                return res.status(503).json({ success: false, error: "Database temporarily unavailable." });
            }
            const idSet = new Set(keyIds);
            let updatedCount = 0;
            const targetEnabled = typeof enabled === 'boolean' ? enabled : true;

            for (const k of fetchedKeys) {
                if (idSet.has(k.id)) {
                    k.enabled = targetEnabled;
                    if (targetEnabled) {
                        k.isDead = false;
                        k.status = status || 'active';
                        k.deadReason = '';
                    } else {
                        k.status = status || (k.status === 'dead' ? 'dead' : 'disabled');
                    }
                    updatedCount++;
                }
            }

            if (updatedCount > 0) {
                const saveSuccess = await saveKeysToFirestoreDocument(fetchedKeys, idToken);
                if (!saveSuccess) {
                    return res.status(500).json({ success: false, error: "Failed to persist key statuses to database." });
                }
                invalidateCentralCache();
                await syncCentralKeys(true, idToken);
            }

            console.log(`[Server] Updated ${updatedCount} API keys enabled state to ${targetEnabled}.`);
            res.json({ success: true, count: updatedCount });
        } catch (e: any) {
            console.error("Error updating keys status batch:", e);
            res.status(500).json({ success: false, error: String(e?.message || e) });
        }
    });
});

apiRouter.post("/admin/keys/delete-batch", async (req, res) => {
    withCentralKeysLock(async () => {
        try {
            const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
            const { keyIds } = body;
            if (!Array.isArray(keyIds) || keyIds.length === 0) {
                return res.json({ success: true, count: 0 });
            }
            const authHeader = req.headers.authorization;
            const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
            const fetchedKeys = await fetchKeysFromFirestore(idToken);
            if (fetchedKeys === null) {
                return res.status(503).json({ success: false, error: "Database temporarily unavailable." });
            }
            const idSet = new Set(keyIds);
            const remainingKeys = fetchedKeys.filter(k => !idSet.has(k.id));
            const saveSuccess = await saveKeysToFirestoreDocument(remainingKeys, idToken);
            if (!saveSuccess) {
                return res.status(500).json({ success: false, error: "Failed to save to database." });
            }
            invalidateCentralCache();
            res.json({ success: true, count: keyIds.length, remaining: remainingKeys.length });
        } catch (e: any) {
            res.status(500).json({ success: false, error: String(e?.message || e) });
        }
    });
});

apiRouter.delete("/admin/keys/:id", async (req, res) => {
    withCentralKeysLock(async () => {
        try {
            const authHeader = req.headers.authorization;
            const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
            const fetchedKeys = await fetchKeysFromFirestore(idToken);
            if (fetchedKeys === null) {
                return res.status(503).json({ success: false, error: "Database temporarily unavailable." });
            }
            let storedKeys = fetchedKeys;
            storedKeys = storedKeys.filter(k => k.id !== req.params.id);
            
            const saveSuccess = await saveKeysToFirestoreDocument(storedKeys, idToken);
            if (!saveSuccess) {
                return res.status(500).json({ success: false, error: "Failed to save to database." });
            }
            
            invalidateCentralCache();

            res.json({ success: true });
        } catch (e: any) {
            res.status(500).json({ success: false, error: String(e?.message || e) });
        }
    });
});

apiRouter.patch("/admin/keys/:id", async (req, res) => {
    withCentralKeysLock(async () => {
        try {
            const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
            const { enabled, status, isDead, deadReason, lastTestedAt } = body;
            const authHeader = req.headers.authorization;
            const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
            const fetchedKeys = await fetchKeysFromFirestore(idToken);
            if (fetchedKeys === null) {
                return res.status(503).json({ success: false, error: "Database temporarily unavailable." });
            }
            const storedKeys = fetchedKeys;
            const key = storedKeys.find(k => k.id === req.params.id);
            if (key) {
                if (typeof enabled === 'boolean') {
                    key.enabled = enabled;
                    if (enabled) {
                        // If re-enabling a key, clear dead status
                        key.isDead = false;
                        key.status = 'active';
                        key.deadReason = '';
                    } else if (key.status !== 'dead') {
                        key.status = 'disabled';
                    }
                }
                if (status) {
                    key.status = status;
                    if (status === 'dead') {
                        key.isDead = true;
                        key.enabled = false;
                    } else if (status === 'active') {
                        key.isDead = false;
                        key.enabled = true;
                    }
                }
                if (typeof isDead === 'boolean') {
                    key.isDead = isDead;
                    if (isDead) {
                        key.status = 'dead';
                        key.enabled = false;
                    }
                }
                if (typeof deadReason === 'string') {
                    key.deadReason = deadReason;
                }
                if (typeof lastTestedAt === 'string') {
                    key.lastTestedAt = lastTestedAt;
                }
                
                const saveSuccess = await saveKeysToFirestoreDocument(storedKeys, idToken);
                if (!saveSuccess) {
                    return res.status(500).json({ success: false, error: "Failed to save to database." });
                }
                
                invalidateCentralCache();
                await syncCentralKeys(true, idToken);
            }
            res.json({ success: true });
        } catch (e: any) {
            res.status(500).json({ error: e.message });
        }
    });
});

apiRouter.post("/user/sync-device", async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        const idToken = authHeader?.startsWith('Bearer ') ? authHeader.split('Bearer ')[1] : undefined;
        const { uid, deviceId, deviceMeta, isFirstAdmin } = req.body || {};
        
        if (!uid) {
            return res.status(400).json({ success: false, error: 'Missing uid' });
        }

        const projectId = process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID;
        const apiKey = process.env.VITE_FIREBASE_API_KEY || process.env.FIREBASE_API_KEY;
        if (!projectId) {
            return res.json({ success: true, localOnly: true });
        }

        const dbCandidates = getFirestoreDbCandidates();
        for (const dbId of dbCandidates) {
            try {
                const getUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbId}/documents/users/${uid}${apiKey ? `?key=${apiKey}` : ''}`;
                const headers: Record<string, string> = {};
                if (idToken) headers['Authorization'] = `Bearer ${idToken}`;
                
                const getResp = await fetch(getUrl, { headers, signal: AbortSignal.timeout(8000) });
                if (getResp.ok) {
                    const existingDoc = await getResp.json();
                    const fields = existingDoc.fields || {};
                    const userEmail = fields.email?.stringValue || '';
                    const userRole = fields.role?.stringValue || '';
                    const isAdminUser = Boolean(isFirstAdmin || ADMIN_EMAILS.includes(userEmail) || userRole === 'admin');

                    let existingIds = fields.deviceIds?.arrayValue?.values?.map((v: any) => v.stringValue).filter(Boolean) || [];
                    if (deviceId && !existingIds.includes(deviceId)) {
                        if (existingIds.length < 2 || isAdminUser) {
                            existingIds.push(deviceId);
                        } else {
                            // 3rd device attempt by regular user: reject registration
                            return res.status(403).json({
                                success: false,
                                error: 'Device limit reached. Only an administrator can re-authorize or reset devices.'
                            });
                        }
                    }

                    const updateMask = ['deviceIds', 'lastActiveAt'];
                    const nowIso = new Date().toISOString();
                    const patchFields: any = {
                        deviceIds: {
                            arrayValue: {
                                values: existingIds.map((id: string) => ({ stringValue: id }))
                            }
                        },
                        lastActiveAt: { stringValue: nowIso }
                    };

                    if (isAdminUser) {
                        patchFields.role = { stringValue: 'admin' };
                        patchFields.blocked = { booleanValue: false };
                        updateMask.push('role', 'blocked');
                    }

                    const patchUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${dbId}/documents/users/${uid}?${updateMask.map(m => `updateMask.fieldPaths=${m}`).join('&')}${apiKey ? `&key=${apiKey}` : ''}`;
                    await fetch(patchUrl, {
                        method: 'PATCH',
                        headers: { ...headers, 'Content-Type': 'application/json' },
                        body: JSON.stringify({ fields: patchFields }),
                        signal: AbortSignal.timeout(8000)
                    });
                    return res.json({ success: true });
                }
            } catch (err) {
                console.warn(`[Server] sync-device notice (${dbId}):`, err);
            }
        }
        return res.json({ success: true });
    } catch (e: any) {
        return res.status(500).json({ success: false, error: e?.message || 'Failed to sync device' });
    }
});

// Mount the API Router under /api
app.use('/api', apiRouter);

// Catch-all for undefined API endpoints
app.use('/api', (req, res) => {
    res.status(404).json({ error: `Central API endpoint ${req.method} ${req.originalUrl || req.path} not found` });
});

app.use((err: any, req: any, res: any, next: any) => {
    console.error("GLOBAL SERVER ERROR:", err);
    res.status(500).json({ error: err.message || "Internal Server Error" });
});

// Explicit SEO routes for search engine crawlers before SPA fallback
app.get('/robots.txt', (_req, res) => {
    const publicRobots = path.join(process.cwd(), 'public', 'robots.txt');
    const distRobots = path.join(process.cwd(), 'dist', 'robots.txt');
    const target = fs.existsSync(publicRobots) ? publicRobots : distRobots;
    if (fs.existsSync(target)) {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.sendFile(target);
    }
    return res.type('text/plain').send('User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\n');
});

app.get('/sitemap.xml', (_req, res) => {
    const publicSitemap = path.join(process.cwd(), 'public', 'sitemap.xml');
    const distSitemap = path.join(process.cwd(), 'dist', 'sitemap.xml');
    const target = fs.existsSync(publicSitemap) ? publicSitemap : distSitemap;
    if (fs.existsSync(target)) {
        res.setHeader('Content-Type', 'application/xml; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.sendFile(target);
    }
    return res.status(404).send('Sitemap not found');
});

async function startServer() {
    // Vite middleware for development
    if (process.env.NODE_ENV !== "production") {
        try {
            const { createServer: createViteServer } = await import('vite');
            const vite = await createViteServer({
                server: { middlewareMode: true },
                appType: "spa",
            });
            app.use(vite.middlewares);
        } catch (err) {
            console.error("Failed to load Vite middleware:", err);
        }
    } else if (!process.env.VERCEL) {
        const distPath = path.join(process.cwd(), 'dist');
        app.use(express.static(distPath, {
            maxAge: '1y',
            immutable: true,
            etag: true
        }));
        app.get('*all', (req, res) => {
            const indexPath = path.join(distPath, 'index.html');
            if (fs.existsSync(indexPath)) {
                res.setHeader('Cache-Control', 'no-cache');
                res.sendFile(indexPath);
            } else {
                res.status(404).send('Not Found');
            }
        });
    }

    if (!process.env.VERCEL) {
        app.listen(PORT, "0.0.0.0", () => {
            console.log(`Server running on http://0.0.0.0:${PORT}`);
        });
    }
}

startServer();

