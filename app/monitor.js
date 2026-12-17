// Sbee izleme katmanı: VBR REST API'den (port 9419) periyodik durum toplama,
// kural motoru ve olay geçmişi. Veeam Intelligence kotası HARCAMAZ.
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

const REST_PORT = Number(process.env.VBR_REST_PORT || 9419);
const POLL_INTERVAL_MS = Number(process.env.MONITOR_INTERVAL_MS || 5 * 60 * 1000);
const SESSION_WINDOW_H = Number(process.env.MONITOR_SESSION_WINDOW_H || 24);
const RPO_HOURS = Number(process.env.MONITOR_RPO_HOURS || 26);
const REPO_WARN_PCT = Number(process.env.MONITOR_REPO_WARN_PCT || 80);
const REPO_CRIT_PCT = Number(process.env.MONITOR_REPO_CRIT_PCT || 90);
const LICENSE_WARN_DAYS = Number(process.env.MONITOR_LICENSE_WARN_DAYS || 30);
const EVENTS_FILE = process.env.EVENTS_FILE || '/web/data/events.json';
const MAX_EVENTS = 500;

// Sunucu sürümüne göre desteklenen API sürümü değişir; yeniden eskiye dener,
// tutanı sunucu bazında ezberleriz.
const API_VERSIONS = ['1.3-rev1', '1.3-rev0', '1.2-rev1', '1.2-rev0', '1.1-rev1'];

// serverId -> { apiVersion, token, tokenExpiresAt }
const authCache = new Map();

// Kalıcı bağlantı havuzu: her sorgu için yeni TLS bağlantısı açmak yerine
// en fazla 8 bağlantıyı tekrar kullan — yoğun VBR'da bağlantı fırtınasını önler
const restAgent = new https.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4 });

function restRequest(host, apiPath, { method = 'GET', headers = {}, body = null, timeoutMs = 20000 } = {}) {
    return new Promise((resolve, reject) => {
        const req = https.request({
            hostname: host,
            port: REST_PORT,
            path: apiPath,
            method,
            headers,
            rejectUnauthorized: false,
            timeout: timeoutMs,
            agent: restAgent,
        }, (res) => {
            let data = '';
            res.on('data', (ch) => { data += ch; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(data); } catch { /* metin cevap */ }
                resolve({ status: res.statusCode, json });
            });
        });
        req.on('timeout', () => req.destroy(new Error('REST isteği zaman aşımına uğradı')));
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

async function getToken(srv) {
    const cached = authCache.get(srv.id);
    if (cached?.token && cached.tokenExpiresAt > Date.now() + 60_000) return cached;

    const form = new URLSearchParams({
        grant_type: 'password',
        username: srv.username,
        password: srv.password,
    }).toString();
    const host = new URL(srv.webUrl).hostname;
    const versions = cached?.apiVersion ? [cached.apiVersion] : API_VERSIONS;
    let lastErr = null;
    for (const v of versions) {
        try {
            const res = await restRequest(host, '/api/oauth2/token', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'x-api-version': v,
                },
                body: form,
            });
            if (res.status === 200 && res.json?.access_token) {
                const entry = {
                    apiVersion: v,
                    token: res.json.access_token,
                    tokenExpiresAt: Date.now() + Math.max(60, (res.json.expires_in || 900) - 60) * 1000,
                };
                authCache.set(srv.id, entry);
                return entry;
            }
            lastErr = new Error(`Kimlik doğrulama başarısız (HTTP ${res.status}${res.json?.message ? ': ' + res.json.message : ''})`);
            // 401 = parola yanlış, sürüm denemeye devam etmenin anlamı yok
            if (res.status === 401) break;
        } catch (err) {
            lastErr = err;
        }
    }
    authCache.delete(srv.id);
    throw lastErr || new Error('Kimlik doğrulama başarısız');
}

async function restGet(srv, auth, apiPath, timeoutMs) {
    const host = new URL(srv.webUrl).hostname;
    const res = await restRequest(host, apiPath, {
        headers: {
            Authorization: 'Bearer ' + auth.token,
            'x-api-version': auth.apiVersion,
        },
        timeoutMs,
    });
    if (res.status === 401) {
        authCache.delete(srv.id);
        throw new Error('Oturum süresi doldu (401)');
    }
    return res;
}

// --- Olay geçmişi (kalıcı) ---
let events = [];
try {
    const saved = JSON.parse(fs.readFileSync(EVENTS_FILE, 'utf8'));
    if (Array.isArray(saved)) events = saved;
} catch { /* ilk çalıştırma */ }

function persistEvents() {
    try {
        fs.mkdirSync(path.dirname(EVENTS_FILE), { recursive: true });
        fs.writeFileSync(EVENTS_FILE, JSON.stringify(events.slice(-MAX_EVENTS)));
    } catch (err) {
        console.error('events persist failed:', err?.message || err);
    }
}

function addEvent(type, alert) {
    events.push({
        ts: new Date().toISOString(),
        type, // 'raised' | 'resolved'
        level: alert.level,
        server: alert.server,
        code: alert.code,
        message: alert.message,
        key: alert.key,
    });
    if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
    persistEvents();
}

// --- Kural motoru ---
// Veri kaybı riski taşımayan altyapı/sistem oturum türleri
const SYSTEM_SESSION_TYPES = new Set([
    'VolumesDiscover', 'AgentDiscovery', 'SecurityComplianceAnalyzer',
    'InfrastructureRescan', 'RepositoryMaintenance', 'DatabaseMaintenance',
    'AgentDiscoveryImport',
]);

function evaluateRules(snap) {
    const alerts = [];
    const S = snap.server;
    const add = (level, code, message, keySuffix) => alerts.push({
        key: `${code}:${snap.serverId}:${keySuffix || ''}`,
        level, code, message, server: S, serverId: snap.serverId,
    });

    if (snap.error) {
        add('critical', 'unreachable', `${S}: sunucuya erişilemiyor veya kimlik doğrulama başarısız — ${snap.error}`);
        return alerts;
    }
    for (const j of snap.failedJobs || []) {
        // Sistem oturumları (discovery, compliance vb.) veri kaybı riski taşımaz → uyarı
        const level = SYSTEM_SESSION_TYPES.has(j.type) ? 'warning' : 'critical';
        add(level, 'job-failed', `${S}: "${j.name}" job'ı başarısız${j.message ? ' — ' + j.message : ''}`, j.name);
    }
    for (const j of snap.warningJobs || []) {
        add('warning', 'job-warning', `${S}: "${j.name}" job'ı uyarıyla tamamlandı${j.message ? ' — ' + j.message : ''}`, j.name);
    }
    for (const j of snap.staleJobs || []) {
        add('warning', 'job-stale', `${S}: "${j.name}" ${RPO_HOURS} saattir hiç çalışmamış (son çalışma: ${j.lastRun || 'bilinmiyor'})`, j.name);
    }
    for (const r of snap.repositories || []) {
        if (r.usedPct == null) continue;
        if (r.usedPct >= REPO_CRIT_PCT) {
            add('critical', 'repo-full', `${S}: "${r.name}" deposu %${r.usedPct} dolu (${r.freeGB} GB boş kaldı)`, r.name);
        } else if (r.usedPct >= REPO_WARN_PCT) {
            add('warning', 'repo-warn', `${S}: "${r.name}" deposu %${r.usedPct} doluluğa ulaştı (${r.freeGB} GB boş)`, r.name);
        }
    }
    if (snap.malware?.count > 0) {
        const m = snap.malware.events[0];
        add('critical', 'malware', `${S}: ${snap.malware.count} kötü amaçlı yazılım/şüpheli aktivite tespiti${m ? ' (son: ' + (m.machine || '?') + ')' : ''}`);
    }
    if (snap.license?.expirationDate) {
        const days = Math.floor((new Date(snap.license.expirationDate) - Date.now()) / 86_400_000);
        if (days >= 0 && days <= LICENSE_WARN_DAYS) {
            add(days <= 7 ? 'critical' : 'warning', 'license', `${S}: lisansın bitmesine ${days} gün kaldı`);
        }
    }
    return alerts;
}

// --- Veri toplama ---
function pickSessionInfo(s) {
    return {
        name: s.name,
        type: s.sessionType,
        endTime: s.endTime || null,
        result: s.result?.result || 'None',
        message: (s.result?.message || '').slice(0, 300),
    };
}

async function collectServer(srv) {
    const snap = {
        serverId: srv.id,
        server: srv.name,
        product: srv.product,
        fetchedAt: new Date().toISOString(),
    };
    if (srv.product !== 'vbr') {
        snap.error = 'İzleme şimdilik yalnızca VBR sunucularını destekliyor';
        snap.unsupported = true;
        return snap;
    }
    try {
        const auth = await getToken(srv);
        snap.apiVersion = auth.apiVersion;
        const since = new Date(Date.now() - SESSION_WINDOW_H * 3600_000).toISOString();

        const [jobsRes, sessionsRes, reposRes, malwareRes, licenseRes] = await Promise.all([
            restGet(srv, auth, '/api/v1/jobs/states?limit=500'),
            restGet(srv, auth, `/api/v1/sessions?limit=500&createdAfterFilter=${encodeURIComponent(since)}`),
            restGet(srv, auth, '/api/v1/backupInfrastructure/repositories/states?limit=500'),
            restGet(srv, auth, `/api/v1/malwareDetection/events?limit=100&detectedAfterTimeUtcFilter=${encodeURIComponent(since)}`).catch(() => null),
            restGet(srv, auth, '/api/v1/license').catch(() => null),
        ]);

        // Job durumları
        const jobs = jobsRes.json?.data || [];
        snap.jobs = {
            total: jobs.length,
            disabled: jobs.filter((j) => /disabled/i.test(j.status || '')).length,
            running: jobs.filter((j) => /running|working/i.test(j.status || '')).length,
        };
        snap.jobList = jobs.map((j) => ({
            name: j.name,
            type: j.type,
            status: j.status,
            lastResult: j.lastResult,
            lastRun: j.lastRun || null,
            nextRun: j.nextRun || null,
        }));

        // Son 24 saatin session sonuçları (bitmiş olanlar)
        const sessions = (sessionsRes.json?.data || []).filter((s) => s.endTime || /stopped/i.test(s.state || ''));
        const byResult = { Success: 0, Warning: 0, Failed: 0, None: 0 };
        for (const s of sessions) {
            const r = s.result?.result || 'None';
            byResult[r] = (byResult[r] || 0) + 1;
        }
        snap.sessions = {
            windowHours: SESSION_WINDOW_H,
            total: sessions.length,
            success: byResult.Success,
            warning: byResult.Warning,
            failed: byResult.Failed,
        };
        // Aynı job'ın en güncel sonucu esas alınır (gece düşüp sabah düzelen job "başarısız" sayılmasın)
        const latestByName = new Map();
        for (const s of sessions) {
            const prev = latestByName.get(s.name);
            if (!prev || new Date(s.endTime || 0) > new Date(prev.endTime || 0)) latestByName.set(s.name, s);
        }
        snap.failedJobs = [...latestByName.values()]
            .filter((s) => s.result?.result === 'Failed')
            .map(pickSessionInfo);
        snap.warningJobs = [...latestByName.values()]
            .filter((s) => s.result?.result === 'Warning')
            .map(pickSessionInfo);

        // RPO: etkin ve zamanlanmış (nextRun'ı olan) ama RPO_HOURS'tır çalışmamış job'lar
        const cutoff = Date.now() - RPO_HOURS * 3600_000;
        snap.staleJobs = jobs
            .filter((j) => !/disabled/i.test(j.status || '') && j.nextRun)
            .filter((j) => j.lastRun && new Date(j.lastRun).getTime() < cutoff)
            .map((j) => ({ name: j.name, lastRun: j.lastRun }));

        // Depolar
        snap.repositories = (reposRes.json?.data || []).map((r) => {
            const cap = Number(r.capacityGB) || 0;
            const free = Number(r.freeGB) || 0;
            return {
                name: r.name,
                type: r.type,
                capacityGB: cap,
                freeGB: free,
                usedPct: cap > 0 ? Math.round(((cap - free) / cap) * 100) : null,
            };
        });

        // Malware tespitleri (12.1+; eski sürümde 404 → null)
        if (malwareRes?.status === 200 && Array.isArray(malwareRes.json?.data)) {
            snap.malware = {
                count: malwareRes.json.data.length,
                events: malwareRes.json.data.slice(0, 10).map((e) => ({
                    time: e.detectionTimeUtc || e.createdOn || null,
                    machine: e.machine?.displayName || e.machine?.name || null,
                    details: (e.details || '').slice(0, 200),
                })),
            };
        }

        // Lisans (Backup Viewer rolünde 403 döner → sessizce atlanır;
        // 13.x'te bitiş tarihi instanceLicenseSummary altına taşınmış olabilir)
        if (licenseRes?.status === 200 && licenseRes.json) {
            snap.license = {
                edition: licenseRes.json.edition || null,
                status: licenseRes.json.status || null,
                expirationDate: licenseRes.json.expirationDate
                    || licenseRes.json.instanceLicenseSummary?.expirationDate
                    || null,
            };
        }
    } catch (err) {
        snap.error = String(err?.message || err);
    }
    return snap;
}

// --- Durum makinesi ---
let latest = { fetchedAt: null, servers: [], alerts: [] };
let prevAlertKeys = new Map(); // key -> alert (önceki turdan)
let pollTimer = null;
let polling = null;
let listServers = () => [];

function overallLevel(alerts) {
    if (alerts.some((a) => a.level === 'critical')) return 'critical';
    if (alerts.some((a) => a.level === 'warning')) return 'warning';
    return 'ok';
}

async function pollOnce() {
    const servers = listServers().filter((s) => !s.disabled);
    const snaps = await Promise.all(servers.map(collectServer));
    const alerts = snaps.flatMap(evaluateRules);

    // raised/resolved olayları üret
    const nowKeys = new Map(alerts.map((a) => [a.key, a]));
    for (const [key, alert] of nowKeys) {
        if (!prevAlertKeys.has(key)) addEvent('raised', alert);
    }
    for (const [key, alert] of prevAlertKeys) {
        if (!nowKeys.has(key)) addEvent('resolved', alert);
    }
    prevAlertKeys = nowKeys;

    latest = {
        fetchedAt: new Date().toISOString(),
        overall: overallLevel(alerts),
        servers: snaps,
        alerts,
    };
    return latest;
}

export function startMonitor(getServers) {
    listServers = getServers;
    const run = () => {
        if (polling) return polling;
        polling = pollOnce()
            .catch((err) => console.error('monitor poll failed:', err?.message || err))
            .finally(() => { polling = null; });
        return polling;
    };
    run();
    pollTimer = setInterval(run, POLL_INTERVAL_MS);
    pollTimer.unref?.();
    console.log(`monitor: ${POLL_INTERVAL_MS / 1000}s aralıkla izleme başladı`);
}

export async function forcePoll() {
    if (polling) return polling.then(() => latest);
    await pollOnce();
    return latest;
}

export function getStatus() {
    return latest;
}

export function getEvents(limit = 50) {
    return events.slice(-limit).reverse();
}

// --- Müşteri raporu: ada göre (job adı ya da resource pool/folder) eşleşen
// backup/replikasyon job'ları, yedekler, restore point'ler ve saklama politikası.
// Tamamı VBR REST'ten gelir; Intelligence kotası harcamaz.
function trLower(s) {
    return String(s || '').toLocaleLowerCase('tr');
}

// Sorguyu parçalara ayır: "FirmaPerakende" → firmaperakende, firma, perakende
// (snapshot volume adları çoğu zaman müşteri adının yalnızca bir parçasını taşır)
function matchTokens(q) {
    const base = trLower(q).trim();
    const camel = String(q).replace(/([a-zçğıöşü0-9])([A-ZÇĞİÖŞÜ])/g, '$1 $2');
    const parts = [...base.split(/[-_ .]+/), ...camel.split(/[\s\-_.]+/).map(trLower)];
    return [...new Set([base, ...parts])].filter((t) => t.length >= 4);
}

function retentionText(rp) {
    if (!rp?.type) return null;
    if (/day/i.test(rp.type)) return `${rp.quantity} gün saklanır`;
    return `son ${rp.quantity} restore point saklanır`;
}

// Job zamanlamasını insan diline çevir ("Günde 1, saat 18:00" gibi)
function scheduleText(sch) {
    if (!sch) return null;
    if (sch.runAutomatically === false) return 'Manuel çalıştırılır';
    if (sch.daily?.isEnabled) {
        const k = sch.daily.dailyKind;
        const base = k === 'Everyday' ? 'Günde 1'
            : k === 'WeekDays' ? 'Hafta içi günde 1'
            : `Haftada ${(sch.daily.days || []).length} gün`;
        return `${base}, saat ${sch.daily.localTime || '?'}`;
    }
    if (sch.monthly?.isEnabled) {
        const when = sch.monthly.isLastDayOfMonth
            ? 'ay sonu'
            : [sch.monthly.dayNumberInMonth, sch.monthly.dayOfWeek].filter(Boolean).join('. ');
        return `Ayda 1 (${when}, saat ${sch.monthly.localTime || '?'})`;
    }
    if (sch.periodically?.isEnabled) {
        const k = sch.periodically.periodicallyKind || '';
        const unit = /hour/i.test(k) ? 'saatte' : /min/i.test(k) ? 'dakikada' : k + '';
        return `Her ${sch.periodically.frequency} ${unit} bir`;
    }
    if (sch.afterThisJob?.isEnabled) return 'Zincirleme (önceki job bitince)';
    if (sch.continuously?.isEnabled) return 'Sürekli';
    return null;
}

// GFS (uzun dönem saklama): "ayda 1 → 12 ay" gibi
function gfsText(g) {
    if (!g?.isEnabled) return null;
    const p = [];
    if (g.weekly?.isEnabled) p.push(`haftada 1 → ${g.weekly.keepForNumberOfWeeks} hafta`);
    if (g.monthly?.isEnabled) p.push(`ayda 1 → ${g.monthly.keepForNumberOfMonths} ay`);
    if (g.yearly?.isEnabled) p.push(`yılda 1 → ${g.yearly.keepForNumberOfYears} yıl`);
    return p.length ? p.join(' · ') : null;
}

// "musteri1-*, depo" gibi virgüllü desen listesinden VM adı eşleştiricisi üretir.
// '*' joker olarak çalışır (başta/sonda/ortada); jokersiz desen alt dize araması yapar.
// Ortak job'ı paylaşan müşterileri makine adından ayırmak için kullanılır.
function vmMatcher(spec) {
    const pats = String(spec || '').split(',').map((s) => trLower(s).trim()).filter(Boolean);
    if (!pats.length) return null;
    const tests = pats.map((p) => {
        if (p.includes('*')) {
            const rx = new RegExp('^' + p.split('*').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
            return (name) => rx.test(name);
        }
        return (name) => name.includes(p);
    });
    // Replika/snapshot türevi adlar kaynak VM adına indirgenir ki tek desen hepsini yakalasın
    return (raw) => {
        const name = trLower(String(raw || '')).replace(/ \([^)]*\)$/, '').replace(/[_-]rep(lica)?$/, '');
        return tests.some((t) => t(name));
    };
}

// vCenter klasörü → içindeki VM adları (Veeam ONE'ın "VM folders" kapsamıyla aynı).
// Sunucuya kayıtlı TÜM vCenter'lar taranır; görünüm VmsAndTemplates (klasör hiyerarşisi),
// parentContainerNameFilter klasör adıyla süzer. Adlar rapor eşleştirmesiyle aynı
// biçimde temizlenir (sondaki parantezli ek atılır, küçük harfe çevrilir).
async function folderVmNames(srv, auth, folderName) {
    const names = new Set();
    const hostsRes = await restGet(srv, auth, '/api/v1/inventory/vmware/hosts?limit=100', 60000).catch(() => null);
    const vcs = (hostsRes?.json?.data || []).filter((h) => /vcenter/i.test(h.type || ''));
    for (const vc of vcs) {
        for (let skip = 0, page = 0; page < 10; page++, skip += 500) {
            const res = await restGet(srv, auth,
                `/api/v1/inventory/vmware/hosts/${encodeURIComponent(vc.name)}?limit=500&skip=${skip}`
                + '&hierarchyTypeFilter=VmsAndTemplates&typeFilter=VirtualMachine'
                + `&parentContainerNameFilter=${encodeURIComponent(folderName)}`, 90000).catch(() => null);
            const items = res?.json?.data || [];
            for (const it of items) names.add(trLower(String(it.name || '')).replace(/ \([^)]*\)$/, ''));
            if (items.length < 500) break;
        }
    }
    return names;
}

// Tüm sunuculardaki vCenter klasörlerinin birleşik listesi (arayüzdeki otomatik
// tamamlama için). Klasörler seyrek değiştiğinden 10 dk önbelleklenir.
let folderListCache = { ts: 0, names: [] };
export async function listVmFolders() {
    if (Date.now() - folderListCache.ts < 10 * 60 * 1000) return folderListCache.names;
    const names = new Set();
    for (const srv of listServers()) {
        if (srv.product !== 'vbr') continue;
        try {
            const auth = await getToken(srv);
            const hostsRes = await restGet(srv, auth, '/api/v1/inventory/vmware/hosts?limit=100', 30000);
            const vcs = (hostsRes.json?.data || []).filter((h) => /vcenter/i.test(h.type || ''));
            for (const vc of vcs) {
                for (let skip = 0, page = 0; page < 4; page++, skip += 500) {
                    const res = await restGet(srv, auth,
                        `/api/v1/inventory/vmware/hosts/${encodeURIComponent(vc.name)}?limit=500&skip=${skip}`
                        + '&hierarchyTypeFilter=VmsAndTemplates&typeFilter=Folder', 60000).catch(() => null);
                    const items = res?.json?.data || [];
                    for (const it of items) {
                        const n = String(it.name || '').trim();
                        // Sistem klasörlerini listeleme
                        if (n && !/^(vCLS|Template|Templates|Discovered virtual machine)$/i.test(n)) names.add(n);
                    }
                    if (items.length < 500) break;
                }
            }
        } catch { /* ulaşılamayan sunucu klasörsüz geçilir */ }
    }
    const list = [...names].sort((a, b) => a.localeCompare(b, 'tr'));
    if (list.length) folderListCache = { ts: Date.now(), names: list };
    return list;
}

// ZAMANLANMIŞ raporların sade içeriği: dönemde (son N gün) ÇALIŞAN job koşuları,
// makine adı + Success/Warning/Failed. Başka hiçbir şey yok — detaylı envanter
// raporu (customerReport) web ekranındaki manuel rapor için kalır.
// Veri kaynağı /api/v1/sessions (+ taskSessions): restore point taraması yapılmaz,
// bu yüzden saniyeler sürer ve ortak (çok müşterili) job'larda makine süzmesi
// görev listesinden yapılır.
export async function simpleJobReport(name, days = 1, types = 'all', vmSpec = null, folderSpec = null) {
    const q = trLower(String(name));
    const nDays = Number(days) >= 1 && Number(days) <= 90 ? Number(days) : 1;
    const out = {
        query: String(name), days: nDays, types: types || 'all',
        vmFilter: vmSpec || null, folder: folderSpec || null,
        generatedAt: new Date().toISOString(), servers: [],
    };
    // Sunucular paralel taranır: erişilemeyen bir sunucu (ör. kapalı lab)
    // diğerlerinin raporunu bekletmesin
    const srvList = listServers().filter((srv) => !srv.disabled && (!srv.product || srv.product === 'vbr'));
    out.servers = await Promise.all(srvList.map(async (srv) => {
        const sres = { server: srv.name, sessions: [], warnings: [] };
        try {
            const auth = await getToken(srv);
            let vmMatch = vmMatcher(vmSpec);
            if (folderSpec) {
                const fnames = await folderVmNames(srv, auth, folderSpec);
                sres.folderVmCount = fnames.size;
                // Klasör kapsamı alınamadıysa rapor ÜRETİLMEZ (kapalı düşüş): sessizce
                // job-adı eşleşmesine inmek, ortak job'da BAŞKA müşterilerin
                // makinelerini bu müşterinin mailine sızdırır
                if (!fnames.size) {
                    throw new Error(`"${folderSpec}" klasörünün makine listesi alınamadı (klasör adı hatalı ya da vCenter envanterine geçici erişilemiyor) — bu sunucunun raporu üretilmedi.`);
                }
                const patMatch = vmMatch;
                const clean = (raw) => trLower(String(raw || '')).replace(/\s*\([^)]*\)\s*$/, '').replace(/[_-]rep(lica)?$/i, '');
                vmMatch = (raw) => fnames.has(clean(raw)) || (patMatch ? patMatch(raw) : false);
            }
            // Ada göre modda eşleşme detaylı raporla aynı genişlikte olsun: job adı
            // q'yu içermese de job'ın kapsam nesneleri (klasör/resource pool/VM) içerebilir
            let cfgMatchIds = null;
            if (!vmMatch) {
                const cfgRes = await restGet(srv, auth, '/api/v1/jobs?limit=500', 60000).catch(() => null);
                cfgMatchIds = new Set();
                for (const c of cfgRes?.json?.data || []) {
                    const inc = c?.virtualMachines?.includes || [];
                    if (trLower(c?.name || '').includes(q) || inc.some((o) => trLower(o?.name || '').includes(q))) {
                        cfgMatchIds.add(c.id);
                    }
                }
            }
            const cutoff = Date.now() - nDays * 86400000;
            // Oturumlar yeniden eskiye sayfalanır; pencerenin dışına çıkınca durulur.
            // Sayfalar arası kayma olabileceğinden oturumlar id ile teklenir.
            const sessions = [];
            const seenSes = new Set();
            let reachedCutoff = false;
            let priorSkip = 0; // pencere sınırının bulunduğu sayfa (önceki-koşu araması buradan sürer)
            let historyExhausted = false; // geçmiş pencere içinde tükendi: daha eski koşu yok
            outer: for (let skip = 0, page = 0; page < 24; page++, skip += 500) {
                const sUrl = `/api/v1/sessions?limit=500&skip=${skip}&orderColumn=CreationTime&orderAsc=false`;
                let res = await restGet(srv, auth, sUrl, 60000).catch(() => null);
                if (!res || res.status !== 200) res = await restGet(srv, auth, sUrl, 60000).catch(() => null);
                if (!res || res.status !== 200) {
                    throw new Error(`Oturum listesi alınamadı: ${res ? 'HTTP ' + res.status : 'zaman aşımı/bağlantı hatası'}`);
                }
                const data = res.json?.data || [];
                for (const x of data) {
                    const t = x.creationTime ? new Date(x.creationTime).getTime() : 0;
                    if (t < cutoff) { reachedCutoff = true; priorSkip = skip; break outer; }
                    if (x.id) {
                        if (seenSes.has(x.id)) continue;
                        seenSes.add(x.id);
                    }
                    sessions.push(x);
                }
                if (data.length < 500) { reachedCutoff = true; historyExhausted = true; break; }
                priorSkip = skip + 500;
            }
            if (!reachedCutoff) {
                sres.warnings.push(`Oturum geçmişi çok kalabalık: dönemin tamamı taranamadı, en yeni ${sessions.length} oturum değerlendirildi.`);
            }
            // Yalnız gerçek job koşuları (sistem oturumları değil); tür filtresi uygulanır
            const wantType = (st) => (st === 'BackupJob' ? types !== 'replica' : st === 'ReplicaJob' ? types !== 'backup' : false);
            const candidates = [];
            for (const x of sessions) {
                if (!wantType(x.sessionType)) continue;
                const jobName = String(x.name || '').replace(/\s*\([^)]*\)\s*$/, '');
                if (!vmMatch && !(trLower(jobName).includes(q) || (cfgMatchIds && cfgMatchIds.has(x.jobId)))) continue;
                candidates.push({ x, jobName });
            }
            // Koşu başına görev listesi çağrısı yapılır; bütçe aşılırsa en yeniler kalır.
            // NOT: job bazlı "ilgisiz" atlaması BİLEREK yok — retry koşuları yalnız
            // önceki turda düşen makineleri içerir, tek koşudan job'a karar vermek
            // müşterinin asıl koşusunu rapordan düşürür (çapraz incelemede kanıtlandı)
            const FETCH_CAP = 250;
            if (candidates.length > FETCH_CAP) {
                sres.warnings.push(`Dönemde ${candidates.length} job koşusu var; en yeni ${FETCH_CAP} tanesi değerlendirildi.`);
            }
            const picked = candidates.slice(0, FETCH_CAP);
            const isDone = (x) => !!(x.result?.result && x.result.result !== 'None');
            // Bir koşunun görev listesi: 4×500 sayfalanır (500+ makineli ortak job
            // kuyruğu kaybetmesin), sayfa başına 1 tekrar
            const fetchTasks = async (x) => {
                const tasks = [];
                let taskTotal = null;
                for (let tskip = 0, tp = 0; tp < 4; tp++, tskip += 500) {
                    const tUrl = `/api/v1/sessions/${encodeURIComponent(x.id)}/taskSessions?limit=500&skip=${tskip}`;
                    let tRes = await restGet(srv, auth, tUrl, 90000).catch(() => null);
                    if (!tRes || tRes.status !== 200) tRes = await restGet(srv, auth, tUrl, 90000).catch(() => null);
                    if (!tRes || tRes.status !== 200) {
                        if (tp === 0) return { err: 'makine listesi alınamadı' };
                        break;
                    }
                    const data = tRes.json?.data || [];
                    taskTotal = tRes.json?.pagination?.total ?? taskTotal;
                    tasks.push(...data);
                    if (data.length < 500) break;
                }
                const warn = taskTotal != null && tasks.length < taskTotal
                    ? `görev listesinin tamamı okunamadı (${tasks.length}/${taskTotal})` : null;
                return { tasks, warn };
            };
            const toRows = (tasks) => (vmMatch ? tasks.filter((t2) => vmMatch(t2.name)) : tasks)
                .map((t2) => ({
                    name: t2.name,
                    result: t2.result?.result && t2.result.result !== 'None' ? t2.result.result : (t2.state || null),
                    tEnd: t2.endTime || null,
                    tCreate: t2.creationTime || null,
                }));
            const collected = [];
            const emptyRunning = []; // koşan ama görev listesi henüz boş oturumlar (yeni başlamış retry)
            for (let i = 0; i < picked.length; i += 4) {
                await Promise.all(picked.slice(i, i + 4).map(async ({ x, jobName }) => {
                    const fr = await fetchTasks(x);
                    if (fr.err) {
                        sres.warnings.push(`"${jobName}" (${x.creationTime?.slice(0, 16) || '?'}) koşusunun ${fr.err}.`);
                        return;
                    }
                    if (fr.warn) sres.warnings.push(`"${jobName}" (${x.creationTime?.slice(0, 16) || '?'}): ${fr.warn}.`);
                    const rows = toRows(fr.tasks);
                    if (!rows.length && !isDone(x)) emptyRunning.push(x);
                    if (vmMatch && !rows.length) return; // bu koşuda bu müşterinin makinesi yok
                    const sev = (r) => (r === 'Failed' ? 0 : r === 'Warning' ? 1 : r === 'Success' ? 3 : 2);
                    rows.sort((a, b2) => sev(a.result) - sev(b2.result) || String(a.name).localeCompare(String(b2.name), 'tr'));
                    collected.push({ x, jobName, rows });
                }));
            }
            // Paralel toplandı — yeniden eskiye kronolojik sıraya koy
            collected.sort((a, b2) => new Date(b2.x.creationTime || 0) - new Date(a.x.creationTime || 0));
            const kindOf = (x) => (x.sessionType === 'ReplicaJob' ? 'replica' : 'backup');
            // Devam eden koşu tespiti: pencerede o türde TAMAMLANMIŞ sonuç yoksa,
            // müşteri "koşu bulunamadı" yerine "görev çalışıyor" + bir önceki
            // tamamlanmış günün sonuçlarını görmeli → geriye doğru taranır
            const doneRows = { backup: false, replica: false };
            const runSeen = { backup: false, replica: false };
            for (const r of collected) {
                const k = kindOf(r.x);
                if (r.rows.some((v) => /^(Success|Warning|Failed)$/.test(v.result || ''))) doneRows[k] = true;
                if (!isDone(r.x)) runSeen[k] = true;
            }
            if (!vmMatch) {
                // Görev listesi henüz oluşmamış (Pending) koşular: ortak job'da hangi
                // müşteriye ait olduğu bilinemez, yalnız ada-göre modda sayılır
                for (const { x } of picked) if (!isDone(x)) runSeen[kindOf(x)] = true;
            }
            // Önceki tamamlanmış koşu GÜNÜNÜN tüm eşleşen koşuları alınır (tek koşu
            // değil: ilk bulunan bir retry olabilir ve yalnız düşen makineleri taşır)
            const findPrior = async (kind) => {
                // Pencere tam taranamadıysa geri dolgu YAPILMAZ: pencere içindeki
                // görülmemiş tamamlanmış koşular varken daha eski gün getirmek yanlış olur
                if (historyExhausted || !reachedCutoff) return [];
                const found = [];
                let targetDay = null;
                let tried = 0;
                for (let skip = priorSkip, p = 0; p < 8; p++, skip += 500) {
                    const sUrl = `/api/v1/sessions?limit=500&skip=${skip}&orderColumn=CreationTime&orderAsc=false`;
                    let res = await restGet(srv, auth, sUrl, 60000).catch(() => null);
                    if (!res || res.status !== 200) res = await restGet(srv, auth, sUrl, 60000).catch(() => null);
                    if (!res || res.status !== 200) return found;
                    const data = res.json?.data || [];
                    for (const x of data) {
                        const tms = x.creationTime ? new Date(x.creationTime).getTime() : 0;
                        if (tms >= cutoff) continue;
                        if (x.id && seenSes.has(x.id)) continue; // sayfa kayması: aynı koşu iki kez gelmesin
                        const day = String(x.creationTime || '').slice(0, 10);
                        if (targetDay && day !== targetDay) return found;
                        if (x.sessionType !== (kind === 'replica' ? 'ReplicaJob' : 'BackupJob')) continue;
                        if (!isDone(x)) continue;
                        const jobName = String(x.name || '').replace(/\s*\([^)]*\)\s*$/, '');
                        if (!vmMatch && !(trLower(jobName).includes(q) || (cfgMatchIds && cfgMatchIds.has(x.jobId)))) continue;
                        // Klasör modunda job-önfiltresi yok (ortak job'da süzme görev
                        // listesinden yapılır): çok müşterili sunucuda diğer müşterilerin
                        // koşuları deneme hakkını yemesin diye sınır geniş tutulur
                        if (tried >= 24 || found.length >= 12) return found;
                        tried += 1;
                        const fr = await fetchTasks(x);
                        if (fr.err || !fr.tasks) continue;
                        const rows = toRows(fr.tasks);
                        if (!rows.length) continue;
                        targetDay = targetDay || day;
                        if (x.id) seenSes.add(x.id);
                        found.push({ x, jobName, rows, prior: true });
                    }
                    if (data.length < 500) return found;
                }
                return found;
            };
            for (const k of ['backup', 'replica']) {
                if ((k === 'backup' && types === 'replica') || (k === 'replica' && types === 'backup')) continue;
                if (runSeen[k] && !doneRows[k]) collected.push(...await findPrior(k));
            }
            sres.runningKinds = ['backup', 'replica'].filter((k) => runSeen[k]);
            for (const r of collected) {
                sres.sessions.push({
                    job: r.jobName,
                    kind: r.x.sessionType === 'ReplicaJob' ? 'Replikasyon' : 'Backup',
                    time: r.x.endTime || r.x.creationTime || null,
                    result: isDone(r.x) ? r.x.result.result : 'Çalışıyor',
                    vms: r.rows,
                    prior: r.prior || false,
                });
            }
            if (!collected.length && !sres.warnings.length && !sres.runningKinds.length) {
                sres.note = `Son ${nDays} günde bu müşteriyle eşleşen job koşusu bulunamadı.`;
            }
            // GÜN × MAKİNE pivotu: hücre = o günün en güncel TAMAMLANMIŞ sonucu
            // (retry'lar böyle doğru çöker); tamamlanmış yoksa ve koşu sürüyorsa
            // 'Çalışıyor'. Bitmiş koşudaki sonuçsuz görevler (atlanan makine) yok sayılır.
            const vmAgg = new Map();
            for (const r of collected) {
                const sesDone = isDone(r.x);
                const kind = kindOf(r.x);
                const sesT = r.x.endTime || r.x.creationTime || null;
                for (const v of r.rows) {
                    const vDone = /^(Success|Warning|Failed)$/.test(v.result || '');
                    // Bitmiş koşuda sonuçsuz görev: job tümüyle Failed ise makineye hiç
                    // sıra gelmemiştir → o gün Failed sayılır ("koşu bulunamadı" değil);
                    // job Failed değilse (atlanan/devre dışı makine) yok sayılır
                    let eff = v.result;
                    if (!vDone) {
                        if (sesDone) {
                            if (r.x.result?.result !== 'Failed') continue;
                            eff = 'Failed';
                        } else {
                            eff = 'Çalışıyor';
                        }
                    }
                    const done = eff !== 'Çalışıyor';
                    // Hücre zamanı GÖREV bazlıdır: bitmiş görevde görevin bitiş saati,
                    // koşan/bekleyen görevde koşunun başlangıcı
                    const ct = done ? (v.tEnd || sesT) : (v.tCreate || r.x.creationTime || sesT);
                    const day = String(ct || '').slice(0, 10);
                    if (!day) continue;
                    const key = trLower(String(v.name || ''));
                    if (!vmAgg.has(key)) vmAgg.set(key, { name: v.name, backup: {}, replica: {} });
                    const cells = vmAgg.get(key)[kind];
                    const cur = cells[day];
                    // EN YENİ durum kazanır: retry başladıysa eski Failed nihai gibi
                    // gösterilmez (hücre 'Çalışıyor'a döner), retry bitince gerçek
                    // sonuç yazılır. Failed ancak sonrasında yeniden deneme yoksa kalır.
                    // Eşit zamanda tamamlanmış olan tercih edilir.
                    const ctMs = new Date(ct || 0).getTime();
                    const curMs = cur ? new Date(cur.time || 0).getTime() : -1;
                    if (!cur || ctMs > curMs || (ctMs === curMs && done && !cur.done)) {
                        cells[day] = { result: eff, time: ct, done, jobId: r.x.jobId || null };
                    }
                }
            }
            // Görev listesi henüz oluşmamış koşan retry (ilk saniyeler): aynı job'ın
            // o günkü Failed makineleri retry kapsamındadır → hücreleri 'Çalışıyor'a
            // çevrilir ki eski Failed bu dar pencerede bile nihai gibi görünmesin
            for (const x of emptyRunning) {
                const kind = kindOf(x);
                const rc = x.creationTime || null;
                const day = String(rc || '').slice(0, 10);
                if (!day || !x.jobId) continue;
                for (const e of vmAgg.values()) {
                    const c = e[kind][day];
                    if (c && c.done && c.result === 'Failed' && c.jobId === x.jobId
                        && new Date(c.time || 0).getTime() < new Date(rc).getTime()) {
                        e[kind][day] = { result: 'Çalışıyor', time: rc, done: false, jobId: x.jobId };
                        if (!sres.runningKinds.includes(kind)) sres.runningKinds.push(kind);
                    }
                }
            }
            sres.vms = [...vmAgg.values()];
        } catch (err) {
            sres.error = String(err?.message || err);
        }
        return sres;
    }));

    // Sunucular arası birleşik GÜN×MAKİNE pivotu: aynı makine iki sunucuda da
    // görünüyorsa hücre bazında tamamlanmış ve daha yeni olan kazanır
    const mergedVms = new Map();
    for (const s of out.servers) {
        if (s.error) continue;
        for (const v of s.vms || []) {
            const key = trLower(String(v.name || ''));
            if (!mergedVms.has(key)) {
                mergedVms.set(key, { name: v.name, backup: { ...v.backup }, replica: { ...v.replica } });
                continue;
            }
            const e = mergedVms.get(key);
            for (const k of ['backup', 'replica']) {
                for (const [day, cell] of Object.entries(v[k] || {})) {
                    const cur = e[k][day];
                    // Sunucular arasında da EN YENİ durum kazanır; eşit zamanda
                    // tamamlanmış olan tercih edilir
                    const cellMs = new Date(cell.time || 0).getTime();
                    const curMs = cur ? new Date(cur.time || 0).getTime() : -1;
                    if (!cur || cellMs > curMs || (cellMs === curMs && cell.done && !cur.done)) {
                        e[k][day] = cell;
                    }
                }
            }
        }
    }
    // Pivot sütunları: hücresi olan günler, eskiden yeniye; tablo en çok son 10
    // günü taşır. Kesilen günlerin hücreleri de ATILIR ki özet sayıları ile
    // görünen tablo birbirini tutsun; hücresi kalmayan makine listeden düşer.
    // DİKKAT: out.days dönemin GÜN SAYISIDIR (başlık/konu metinleri kullanır),
    // tarih sütunları out.pivotDays'tedir.
    const daySet = new Set();
    for (const v of mergedVms.values()) {
        for (const k of ['backup', 'replica']) for (const day of Object.keys(v[k] || {})) daySet.add(day);
    }
    let pivotDays = [...daySet].sort();
    if (pivotDays.length > 10) {
        out.daysTrimmed = pivotDays.length - 10;
        pivotDays = pivotDays.slice(-10);
        const show = new Set(pivotDays);
        for (const [key, v] of mergedVms) {
            for (const k of ['backup', 'replica']) {
                for (const day of Object.keys(v[k] || {})) if (!show.has(day)) delete v[k][day];
            }
            if (!Object.keys(v.backup).length && !Object.keys(v.replica).length) mergedVms.delete(key);
        }
    }
    out.pivotDays = pivotDays;
    out.running = out.servers.some((s) => (s.runningKinds || []).length > 0);
    // Makine başına özet: EN YENİ durum (yeniden deneme sürüyorsa 'Çalışıyor' —
    // eski Failed nihai sonuçmuş gibi sayılmaz)
    const latest = (cells) => {
        let best = null;
        for (const c of Object.values(cells || {})) {
            if (!best || new Date(c.time || 0).getTime() > new Date(best.time || 0).getTime()) best = c;
        }
        return best;
    };
    for (const v of mergedVms.values()) {
        v.backupLatest = latest(v.backup)?.result || null;
        v.replicaLatest = latest(v.replica)?.result || null;
    }
    const sevOrd = (r) => (r === 'Failed' ? 0 : r === 'Warning' ? 1 : r === 'Success' ? 3 : r ? 2 : 9);
    const vmRank = (v) => Math.min(sevOrd(v.backupLatest), sevOrd(v.replicaLatest));
    out.vms = [...mergedVms.values()].sort((a, b) => vmRank(a) - vmRank(b) || String(a.name).localeCompare(String(b.name), 'tr'));
    const cnt = (kind) => {
        const c = { total: 0, ok: 0, warn: 0, fail: 0, running: 0 };
        for (const v of out.vms) {
            const r = v[kind + 'Latest'];
            if (!r) continue;
            c.total += 1;
            if (r === 'Success') c.ok += 1;
            else if (r === 'Warning') c.warn += 1;
            else if (r === 'Failed') c.fail += 1;
            else c.running += 1;
        }
        return c;
    };
    out.summary = { backup: cnt('backup'), replica: cnt('replica') };
    // Erişilemeyen sunucular müşteri mailine YAZILMAZ (istenen); gönderen taraf
    // eksik veri riskine karşı bu listeye bakarak karar verir
    out.errorServers = out.servers.filter((s) => s.error).map((s) => s.server);
    // İç uyarılar (eksik görev listesi, bütçe aşımı): MÜŞTERİ ÇIKTISINA GİRMEZ;
    // gönderen taraf loglar ve veri tamamen boşsa göndermeme kararında kullanır
    out.warnings = out.servers.flatMap((s) => (s.warnings || []).map((w) => `${s.server}: ${w}`));
    out.hadFetchIssues = out.warnings.length > 0;
    return out;
}

async function customerReportForServer(srv, q, days, types = 'all', vmSpec = null, folderSpec = null) {
    let vmMatch = vmMatcher(vmSpec);
    const out = { server: srv.name, jobs: [], totals: { jobs: 0, healthy: 0, warning: 0, failed: 0, other: 0, vms: 0, vmsActive: 0, vmsStale: 0, restorePoints: 0, rpBackup: 0, rpSnapshot: 0, rpReplica: 0 } };
    if (srv.product !== 'vbr') {
        out.error = 'Rapor şimdilik yalnızca VBR sunucularını destekliyor';
        return out;
    }
    try {
        const auth = await getToken(srv);
        // vCenter klasörü kapsamı: klasördeki VM adları çekilir, eşleştirici bu ad
        // kümesine (varsa VM desenleriyle birlikte) dönüşür — gerisi aynı akıştır
        if (folderSpec) {
            const fnames = await folderVmNames(srv, auth, folderSpec);
            out.folderVmCount = fnames.size;
            const patMatch = vmMatch;
            vmMatch = (raw) => {
                const name = trLower(String(raw || '')).replace(/ \([^)]*\)$/, '').replace(/[_-]rep(lica)?$/, '');
                return fnames.has(name) || (patMatch ? patMatch(raw) : false);
            };
        }
        // Koruma penceresi: günlük yedek/replika sayımları için toplayıcı
        const dayWin = days ? { cutoff: Date.now() - days * 86400000, backup: {}, replica: {} } : null;
        const [statesRes, configsRes, backupsRes, replicasRes] = await Promise.all([
            restGet(srv, auth, '/api/v1/jobs/states?limit=500'),
            restGet(srv, auth, '/api/v1/jobs?limit=500').catch(() => null),
            restGet(srv, auth, '/api/v1/backups?limit=500').catch(() => null),
            restGet(srv, auth, '/api/v1/replicas?limit=500').catch(() => null),
        ]);
        const states = statesRes.json?.data || [];
        const configs = new Map((configsRes?.json?.data || []).map((c) => [c.id, c]));
        const backups = backupsRes?.json?.data || [];
        const replicas = replicasRes?.json?.data || [];

        // Yedeğin makineleri /api/v1/backups/{id}/objects'ten; nokta sayısı ve
        // tarihler MAKİNE BAŞINA /api/v1/backupObjects/{id}/restorePoints'ten gelir.
        // DİKKAT: restorePoints?backupIdFilter VBR 13.0.1'de yok sayılıyor (tüm
        // ortamın 56 bin noktasını döndürüyor) — asla ona güvenme.
        // Makinenin nokta listesi tek çağrıda çekilir ve İLGİLİ ZİNCİRE (backupId)
        // göre süzülür — böylece snapshot bölümü snapshot sayısını, backup bölümü
        // backup sayısını gösterir; kırılım toplamları da bundan çıkar
        const backupVm = async (o, backupId, activeDays = 7, dayWin = null) => {
            const res = await restGet(srv, auth,
                `/api/v1/backupObjects/${encodeURIComponent(o.id)}/restorePoints?limit=500&orderColumn=CreationTime&orderAsc=false`, 90000)
                .catch(() => null);
            const all = res?.json?.data || [];
            const chain = all.filter((p) => p.backupId === backupId);
            if (dayWin) {
                for (const p of chain) {
                    const t = p.creationTime ? new Date(p.creationTime).getTime() : 0;
                    if (t >= dayWin.cutoff) {
                        const day = String(p.creationTime).slice(0, 10);
                        dayWin.backup[day] = (dayWin.backup[day] || 0) + 1;
                    }
                }
            }
            const newestTs = chain[0]?.creationTime ? new Date(chain[0].creationTime).getTime() : 0;
            return {
                objId: o.id,
                name: o.name,
                active: newestTs > 0 && (Date.now() - newestTs) < activeDays * 86400000,
                restorePoints: all.length ? chain.length : (res?.json?.pagination?.total ?? o.restorePointsCount ?? null),
                newest: chain[0]?.creationTime || null,
                oldest: chain.length ? chain[chain.length - 1].creationTime : null,
            };
        };

        const OBJ_CAP = 150;
        // VM filtresi ön taraması makine listelerini bir kez çeker; backupBlock yeniden sorgulamaz
        const objCache = new Map();
        // VM filtresi modunda makine evreni global backupObjects'ten kurulur:
        // backupId -> [{ obj, chain }] (chain: o makinenin o yedek zincirindeki noktaları, yeniden eskiye)
        let vmObjIndex = null;
        const backupBlock = async (b, activeDays = 7) => {
            // Hızlı yol: evren kurulduysa bu kaydın makineleri ve noktaları hazırdır;
            // /backups/{id}/objects HİÇ çağrılmaz (SOBR'lı dev job'larda 290 sn'de bile
            // dönmediği ölçüldü — job'ların sessizce rapordan düşmesinin nedeni buydu)
            if (vmObjIndex) {
                const vms = (vmObjIndex.get(b.id) || []).map(({ obj, chain }) => {
                    if (dayWin) {
                        for (const p of chain) {
                            const t = p.creationTime ? new Date(p.creationTime).getTime() : 0;
                            if (t >= dayWin.cutoff) {
                                const day = String(p.creationTime).slice(0, 10);
                                dayWin.backup[day] = (dayWin.backup[day] || 0) + 1;
                            }
                        }
                    }
                    const newestTs = chain[0]?.creationTime ? new Date(chain[0].creationTime).getTime() : 0;
                    return {
                        objId: obj.id,
                        name: obj.name,
                        active: newestTs > 0 && (Date.now() - newestTs) < activeDays * 86400000,
                        restorePoints: chain.length,
                        newest: chain[0]?.creationTime || null,
                        oldest: chain.length ? chain[chain.length - 1].creationTime : null,
                    };
                });
                return {
                    name: b.name,
                    activeCount: vms.filter((v) => v.active).length,
                    staleCount: vms.filter((v) => !v.active).length,
                    repository: b.repositoryName || null,
                    vms,
                    totalRestorePoints: vms.reduce((a, v) => a + (v.restorePoints || 0), 0),
                    newestPoint: vms.map((v) => v.newest).filter(Boolean).sort().at(-1) || null,
                    oldestPoint: vms.filter((v) => v.oldest).map((v) => v.oldest).sort()[0] || null,
                };
            }
            let objErr = null;
            let all;
            if (objCache.has(b.id)) {
                all = objCache.get(b.id);
            } else {
                // Yüklü sunucuda büyük makine listeleri 95 sn'yi bulabiliyor (ölçüldü):
                // 180 sn + 1 tekrar — 90 sn iki denemede de yetmiyordu
                const objUrl = `/api/v1/backups/${encodeURIComponent(b.id)}/objects?limit=500`;
                let objsRes = await restGet(srv, auth, objUrl, 180000).catch(() => null);
                if (!objsRes) {
                    objsRes = await restGet(srv, auth, objUrl, 180000)
                        .catch((e) => { objErr = String(e?.message || e); return null; });
                }
                if (!objErr && objsRes && objsRes.status !== 200) {
                    objErr = `HTTP ${objsRes.status}${objsRes.json?.message ? ': ' + objsRes.json.message : ''}`;
                }
                all = objsRes?.json?.data || [];
                if (objsRes?.status === 200) objCache.set(b.id, all);
            }
            const scoped = vmMatch ? all.filter((o) => vmMatch(o.name)) : all;
            const objs = scoped.slice(0, OBJ_CAP);
            const vms = [];
            for (let i = 0; i < objs.length; i += 8) {
                vms.push(...await Promise.all(objs.slice(i, i + 8).map((o) => backupVm(o, b.id, activeDays, dayWin))));
            }
            return {
                name: b.name + (scoped.length > OBJ_CAP ? ` (ilk ${OBJ_CAP}/${scoped.length} makine)` : ''),
                activeCount: vms.filter((v) => v.active).length,
                staleCount: vms.filter((v) => !v.active).length,
                repository: b.repositoryName || null,
                error: objErr ? `Makine listesi alınamadı: ${objErr}` : undefined,
                vms,
                totalRestorePoints: vms.reduce((a, v) => a + (v.restorePoints || 0), 0),
                newestPoint: vms.map((v) => v.newest).filter(Boolean).sort().at(-1) || null,
                oldestPoint: vms.map((v) => v.oldest).filter(Boolean).sort()[0] || null,
            };
        };

        // Depo bilgisi + silinemezlik (immutability): normal ve SOBR uçlarını dene,
        // cevaptaki "immutab*" alanlarını tara (şema depo türüne göre değişiyor)
        const repoCache = new Map();
        const repoInfo = async (id) => {
            if (!id) return null;
            if (repoCache.has(id)) return repoCache.get(id);
            let res = await restGet(srv, auth, `/api/v1/backupInfrastructure/repositories/${encodeURIComponent(id)}`, 30000).catch(() => null);
            if (!res || res.status !== 200) {
                res = await restGet(srv, auth, `/api/v1/backupInfrastructure/scaleOutRepositories/${encodeURIComponent(id)}`, 30000).catch(() => null);
            }
            const j = res?.status === 200 ? res.json : null;
            const scanImmutab = (obj) => {
                const found = [];
                const walk = (o) => {
                    if (!o || typeof o !== 'object') return;
                    for (const [k, v] of Object.entries(o)) {
                        if (/immutab/i.test(k) && (v === null || typeof v !== 'object')) found.push([k, v]);
                        if (v && typeof v === 'object') walk(v);
                    }
                };
                walk(obj);
                return found;
            };
            const immutabText = (found) => {
                const bools = found.filter(([, v]) => typeof v === 'boolean');
                const nums = found.filter(([, v]) => typeof v === 'number' && v > 0);
                const enabled = bools.some(([, v]) => v) || (bools.length === 0 && nums.length > 0);
                if (enabled) return 'Silinemez damgalı' + (nums.length ? ` (${nums[0][1]} gün)` : '');
                return found.length ? 'Silinemezlik kapalı' : null;
            };
            let info = null;
            if (j) {
                let found = scanImmutab(j);
                // SOBR'da silinemezlik üyelerde (extent) tanımlıdır — orada yoksa üyelere in
                if (!found.some(([, v]) => v === true || (typeof v === 'number' && v > 0))) {
                    const extentIds = [];
                    const collect = (o) => {
                        if (!o || typeof o !== 'object') return;
                        for (const [k, v] of Object.entries(o)) {
                            if (/extent/i.test(k) && Array.isArray(v)) {
                                for (const e of v) {
                                    if (typeof e === 'string') extentIds.push(e);
                                    else if (e?.id) extentIds.push(e.id);
                                }
                            } else if (v && typeof v === 'object') collect(v);
                        }
                    };
                    collect(j);
                    for (const eid of extentIds.slice(0, 4)) {
                        const er = await restGet(srv, auth, `/api/v1/backupInfrastructure/repositories/${encodeURIComponent(eid)}`, 30000).catch(() => null);
                        if (er?.status === 200) {
                            const ef = scanImmutab(er.json);
                            if (ef.some(([, v]) => v === true || (typeof v === 'number' && v > 0))) {
                                found = ef;
                                break;
                            }
                            if (ef.length && !found.length) found = ef;
                        }
                    }
                }
                info = { name: j.name || null, immutability: immutabText(found) };
            }
            repoCache.set(id, info);
            return info;
        };

        // Aynı makine birden fazla yedekte görünebilir (storage snapshot + normal
        // backup) — genel toplamlarda her makineyi bir kez say
        // Makineler tekil sayılır; restore point'ler zincir bazında toplanır
        // (her nokta tek bir zincire ait olduğundan çift sayım olmaz)
        const seenObj = new Set(); // obje id'leri — q-modu içerik yoklamasının kimlik eşleşmesi bunu kullanır
        const seenVmName = new Set(); // makine SAYIMI ada göre teklenir: aynı makine yedek+replika bloklarında iki kez görünür
        const addTotals = (blk, rpKind) => {
            for (const v of blk.vms) {
                if (v.objId) seenObj.add(v.objId);
                const key = v.name ? trLower(v.name) : v.objId;
                if (!seenVmName.has(key)) {
                    seenVmName.add(key);
                    out.totals.vms += 1;
                    if (v.active) out.totals.vmsActive += 1;
                    else out.totals.vmsStale += 1;
                }
            }
            out.totals.restorePoints += blk.totalRestorePoints || 0;
            out.totals[rpKind] += blk.totalRestorePoints || 0;
        };

        // Replika noktaları /api/v1/replicaPoints'ten gelir (replicaIdFilter ÇALIŞIYOR;
        // restorePoints?backupIdFilter replika id'sini yok sayıp TÜM ortamı döndürüyor — kullanma).
        // Nokta kaydının adı kaynak VM adıdır; replika kaydının adı değil.
        const replicaVm = async (r, activeDays = 7) => {
            const newestRes = await restGet(srv, auth, `/api/v1/replicaPoints?limit=500&replicaIdFilter=${encodeURIComponent(r.id)}&orderColumn=CreationTime&orderAsc=false`, 60000).catch(() => null);
            const list = newestRes?.json?.data || [];
            const oldestRes = { json: { data: [list[list.length - 1]] } };
            if (dayWin) {
                for (const p of list) {
                    // VM filtresi günlük sayımlara da uygulanır (nokta adı = kaynak VM adı)
                    if (vmMatch && !vmMatch(p?.name || r.name)) continue;
                    const t = p?.creationTime ? new Date(p.creationTime).getTime() : 0;
                    if (t >= dayWin.cutoff) {
                        const day = String(p.creationTime).slice(0, 10);
                        dayWin.replica[day] = (dayWin.replica[day] || 0) + 1;
                    }
                }
            }
            const np = list[0];
            const newestTs = np?.creationTime ? new Date(np.creationTime).getTime() : 0;
            return {
                name: (np?.name || r.name || '?') + (r.state && r.state !== 'Ready' ? ` (${r.state})` : ''),
                active: newestTs > 0 && (Date.now() - newestTs) < activeDays * 86400000,
                restorePoints: newestRes?.json?.pagination?.total ?? null,
                newest: np?.creationTime || null,
                oldest: oldestRes?.json?.data?.[0]?.creationTime || null,
            };
        };

        const REPLICA_CAP = 150;
        const replicaBlock = async (list, activeDays = 7) => {
            const capped = list.slice(0, REPLICA_CAP);
            let vms = [];
            // Sunucuyu boğmamak için 8'erli gruplar halinde sorgula
            for (let i = 0; i < capped.length; i += 8) {
                vms.push(...await Promise.all(capped.slice(i, i + 8).map((r) => replicaVm(r, activeDays))));
            }
            // VM filtresi: replika KAYDININ adı kaynak VM adı değildir — güvenilir ad
            // nokta kayıtlarından gelir, bu yüzden süzme noktalar çekildikten sonra yapılır
            if (vmMatch) vms = vms.filter((v) => vmMatch(v.name));
            const times = vms.filter((v) => v.newest);
            return {
                name: 'Replikalar' + (list.length > REPLICA_CAP ? ` (ilk ${REPLICA_CAP}/${list.length})` : ''),
                activeCount: vms.filter((v) => v.active).length,
                staleCount: vms.filter((v) => !v.active).length,
                repository: null,
                vms,
                totalRestorePoints: vms.reduce((a, v) => a + (v.restorePoints || 0), 0),
                newestPoint: times.length ? times.map((v) => v.newest).sort().at(-1) : null,
                oldestPoint: vms.filter((v) => v.oldest).map((v) => v.oldest).sort()[0] || null,
            };
        };

        // Eşleşme: job adı q içerir YA DA job'ın kapsamındaki resource pool/folder/VM adı q içerir.
        // VM filtresi verilmişse müşteri adı eşleşmede KULLANILMAZ (yalnız başlıktır):
        // seçici tamamen makine adı desenidir — ortak job'ı paylaşan müşteriler böyle ayrılır.
        const matched = states.filter((s) => {
            const inc = configs.get(s.id)?.virtualMachines?.includes || [];
            if (vmMatch) return inc.some((o) => vmMatch(o.name));
            if (trLower(s.name).includes(q)) return true;
            return inc.some((o) => trLower(o.name).includes(q));
        });
        // Kapsamı folder/resource pool olan ortak job'larda VM adları konfigde görünmez —
        // yedek içeriğini yoklayıp deseni tutan makinesi olan job'ları da kapsa
        let repMatchIds = null; // desene uyan replika kayıt id'leri (yalnız vmFilter modunda dolar)
        if (vmMatch) {
            const have = new Set(matched.map((s) => s.id));
            // Makine evreni global /backupObjects listesinden kurulur (435 obje ~2 sn,
            // ölçüldü) ve obje→yedek eşlemesi nokta listelerindeki backupId'den çıkar.
            // Eski yol (her yedek kaydına /objects) SOBR'lı job'larda zaman aşımına düşüp
            // müşterinin asıl yedek job'ını sessizce rapordan düşürüyordu.
            vmObjIndex = new Map();
            // Evren alınamazsa rapor SESSİZCE boş kalmasın: sayfa başına 1 tekrar,
            // yine olmazsa sunucu raporu hatayla işaretlenir (hatalı sonuç önbelleğe
            // girmez, zamanlanmış mail de temiz görünümlü boş rapor göndermez).
            // Sayfalama sırasında kayma olabileceğinden objeler id ile teklenir.
            const univ = [];
            const seenObjIds = new Set();
            let univTotal = null;
            for (let skip = 0, page = 0; page < 40; page++, skip += 500) {
                const uUrl = `/api/v1/backupObjects?limit=500&skip=${skip}`;
                let res = await restGet(srv, auth, uUrl, 120000).catch(() => null);
                if (!res || res.status !== 200) res = await restGet(srv, auth, uUrl, 120000).catch(() => null);
                if (!res || res.status !== 200) {
                    throw new Error(`Makine evreni alınamadı (backupObjects sayfa ${page + 1}): ${res ? 'HTTP ' + res.status : 'zaman aşımı/bağlantı hatası'}`);
                }
                const items = res.json?.data || [];
                univTotal = res.json?.pagination?.total ?? univTotal;
                for (const o of items) {
                    if (o?.id && !seenObjIds.has(o.id)) { seenObjIds.add(o.id); univ.push(o); }
                }
                if (items.length < 500) break;
                if (univTotal != null && univ.length >= univTotal) break;
            }
            if (univTotal != null && univ.length < univTotal) {
                (out.warnings ||= []).push(`Makine evreninin tamamı taranamadı: ${univ.length}/${univTotal} obje (sayfa sınırı) — eksik makineler rapora girmemiş olabilir.`);
            }
            const hits = univ.filter((o) => vmMatch(o.name));
            const ptFails = [];
            for (let i = 0; i < hits.length; i += 8) {
                await Promise.all(hits.slice(i, i + 8).map(async (obj) => {
                    // Noktalar sayfalanır (4×500): yoğun snapshot'lı makinede eski zincir
                    // ilk 500'ün altında kalıp job'ı eşleşme dışı bırakmasın
                    const pts = [];
                    for (let pskip = 0, pg = 0; pg < 4; pg++, pskip += 500) {
                        const ptsUrl = `/api/v1/backupObjects/${encodeURIComponent(obj.id)}/restorePoints?limit=500&skip=${pskip}&orderColumn=CreationTime&orderAsc=false`;
                        // Geçici bir hata makineyi rapordan düşürmesin: 1 tekrar hakkı
                        let res = await restGet(srv, auth, ptsUrl, 90000).catch(() => null);
                        if (!res || res.status !== 200) res = await restGet(srv, auth, ptsUrl, 90000).catch(() => null);
                        if (!res || res.status !== 200) {
                            // İlk sayfa bile yoksa makine kayıp sayılır ve raporda duyurulur;
                            // sonraki sayfa düşerse eldeki en yeni noktalarla devam edilir
                            if (pg === 0) ptFails.push(obj.name);
                            break;
                        }
                        const data = res.json?.data || [];
                        pts.push(...data);
                        if (data.length < 500) break;
                    }
                    const byBackup = new Map();
                    for (const p of pts) {
                        if (!p.backupId) continue;
                        if (!byBackup.has(p.backupId)) byBackup.set(p.backupId, []);
                        byBackup.get(p.backupId).push(p);
                    }
                    for (const [bid, chain] of byBackup) {
                        if (!vmObjIndex.has(bid)) vmObjIndex.set(bid, []);
                        vmObjIndex.get(bid).push({ obj, chain });
                    }
                }));
            }
            if (ptFails.length) {
                (out.warnings ||= []).push(`${ptFails.length} makinenin restore point listesi alınamadı, raporda eksikler: ${ptFails.slice(0, 8).join(', ')}${ptFails.length > 8 ? '…' : ''}`);
            }
            for (const b of backups) {
                if (!vmObjIndex.has(b.id) || have.has(b.jobId)) continue;
                const st = states.find((s) => s.id === b.jobId);
                if (st && !have.has(st.id)) {
                    have.add(st.id);
                    matched.push(st);
                }
            }
            // Replikasyon job'ları /backups'ta görünmez ve replika KAYIT adı kaynak VM
            // adını taşımaz (ör. hepsi "MusteriX-Replication") — kaynak VM adları nokta
            // listesinden taranır: nokta.name = kaynak VM, nokta.replicaId = kayıt id.
            // Ortamın tüm noktaları sayfalanarak bir kez gezilir (500'lük sayfalar).
            repMatchIds = new Set();
            if (types !== 'backup' && replicas.length) {
                for (let skip = 0, page = 0; page < 30; page++, skip += 500) {
                    const res = await restGet(srv, auth, `/api/v1/replicaPoints?limit=500&skip=${skip}`, 90000).catch(() => null);
                    const pts = res?.json?.data || [];
                    for (const p of pts) {
                        if (p?.replicaId && vmMatch(p.name)) repMatchIds.add(p.replicaId);
                    }
                    if (pts.length < 500) break;
                }
                for (const r of replicas) {
                    if (!repMatchIds.has(r.id)) continue;
                    const st = states.find((s) => s.id === r.jobId);
                    if (st && !have.has(st.id)) {
                        have.add(st.id);
                        matched.push(st);
                    }
                }
            }
        }

        for (const s of matched) {
            const isReplicaJob = /replica/i.test(s.type || '');
            if (types === 'backup' && isReplicaJob) continue;
            if (types === 'replica' && !isReplicaJob) continue;
            const cfg = configs.get(s.id);
            const inc = cfg?.virtualMachines?.includes || [];
            const matchedScope = vmMatch ? [] : inc.filter((o) => trLower(o.name).includes(q)).map((o) => `${o.type}: ${o.name}`);
            const job = {
                name: s.name,
                kind: /replica/i.test(s.type || '') ? 'Replikasyon' : 'Backup',
                type: s.type,
                status: s.status,
                lastResult: s.lastResult,
                lastRun: s.lastRun || null,
                nextRun: s.nextRun || null,
                retention: retentionText(cfg?.storage?.retentionPolicy)
                    // Replikasyon job'larında saklama jobSettings.restorePointsToKeep'tedir
                    || (cfg?.jobSettings?.restorePointsToKeep
                        ? `son ${cfg.jobSettings.restorePointsToKeep} restore point saklanır` : null)
                    || (cfg?.storage?.retentionPolicy ? JSON.stringify(cfg.storage.retentionPolicy) : null),
                matchedVia: vmMatch ? 'VM filtresi' : (trLower(s.name).includes(q) ? 'job adı' : (matchedScope[0] || 'kapsam')),
                policy: {
                    schedule: scheduleText(cfg?.schedule),
                    gfs: gfsText(cfg?.storage?.gfsPolicy),
                },
                _repoId: cfg?.storage?.backupRepositoryId || null,
                backups: [],
            };

            // Aktiflik penceresi: job periyodunun 3 katı (gunluk→3 gun, aylik→93 gun)
            const sch2 = cfg?.schedule;
            let periodDays = 1;
            if (sch2?.monthly?.isEnabled) periodDays = 31;
            else if (sch2?.periodically?.isEnabled) periodDays = Math.max(1, (sch2.periodically.frequency || 1) / 24);
            const activeDays = Math.max(3, Math.ceil(periodDays * 3));

            // Bu job'a bağlı yedekler → VM'ler, restore point sayıları, en yeni/en eski nokta
            for (const b of backups.filter((x) => x.jobId === s.id)) {
                const blk = await backupBlock(b, activeDays);
                job.backups.push(blk);
                addTotals(blk, 'rpBackup');
            }

            // Replikasyon job'ı ise replika envanterini ekle. VM filtresi varken kayıt
            // adına güvenme: hepsini çek, replicaBlock kaynak VM adına göre süzer
            const jobReplicas = replicas.filter((r) => r.jobId === s.id && (!repMatchIds || repMatchIds.has(r.id)));
            if (jobReplicas.length) {
                const blk = await replicaBlock(jobReplicas, activeDays);
                if (blk.vms.length || !vmMatch) {
                    job.backups.push(blk);
                    addTotals(blk, 'rpReplica');
                }
            }

            // Son çalışmanın makine bazında sonucu: "96 makineden 95 başarılı, 1 başarısız"
            try {
                // Yüklü sunucuda ilk deneme düşebilir — her iki sorguya da 1 tekrar hakkı
                const tryTwice = async (fn) => { try { return await fn(); } catch { return await fn(); } };
                const sesRes = await tryTwice(() => restGet(srv, auth,
                    `/api/v1/sessions?limit=3&jobIdFilter=${encodeURIComponent(s.id)}&orderColumn=CreationTime&orderAsc=false`, 45000));
                const lastDone = (sesRes.json?.data || []).find((x) => x.endTime || /stopped/i.test(x.state || ''));
                if (lastDone) {
                    const tRes = await tryTwice(() => restGet(srv, auth,
                        `/api/v1/sessions/${encodeURIComponent(lastDone.id)}/taskSessions?limit=500`, 90000));
                    // Ortak job'da son çalışma sonucu da yalnız bu müşterinin makineleriyle sınırlanır
                    const tasks = (tRes.json?.data || []).filter((t) => !vmMatch || vmMatch(t.name));
                    if (tasks.length) {
                        const pick = (want) => tasks
                            .filter((t) => t.result?.result === want)
                            .map((t) => ({ name: t.name, message: (t.result?.message || '').slice(0, 250) }));
                        const failedVms = pick('Failed');
                        const warningVms = pick('Warning');
                        job.lastRunTasks = {
                            sessionName: lastDone.name,
                            endTime: lastDone.endTime || null,
                            total: tasks.length,
                            success: tasks.filter((t) => t.result?.result === 'Success').length,
                            warning: warningVms.length,
                            failed: failedVms.length,
                            failedVms,
                            warningVms,
                        };
                    }
                }
            } catch { /* görev detayı alınamazsa rapor onsuz devam eder */ }

            // Çıktısı olmayan job'ları açıklamasız bırakma
            if (!job.backups.length) {
                job.note = /snap/i.test(s.name)
                    ? 'Storage snapshot çıktıları VBR envanterinde job\'a bağlanmaz — bu müşterinin snapshot verileri raporun "Storage Snapshot" bölümünde listelenir.'
                    : 'Bu job\'a bağlı yedek kaydı VBR envanterinde bulunamadı.';
            }

            out.totals.jobs += 1;
            if (s.lastResult === 'Success') out.totals.healthy += 1;
            else if (s.lastResult === 'Warning') out.totals.warning += 1;
            else if (s.lastResult === 'Failed') out.totals.failed += 1;
            else out.totals.other += 1; // calisiyor ya da henuz sonuc yok
            out.jobs.push(job);
        }

        // Job'ı silinmiş / farklı adlandırılmış ama adı eşleşen yedekler de kapsansın.
        // jobId'si boş GUID / türü Unknown olanlar storage snapshot ya da içe aktarılmış
        // yedeklerdir — VBR bunları job'a hiç bağlamaz.
        const ZERO_GUID = '00000000-0000-0000-0000-000000000000';
        const isDetached = (b) => !b.jobId || b.jobId === ZERO_GUID || b.jobType === 'Unknown';
        const matchedIds = new Set(matched.map((s) => s.id));
        const pushOrphan = (b, blk, via) => {
            out.jobs.push({
                name: b.name,
                kind: isDetached(b) ? 'Storage Snapshot' : 'Backup',
                type: b.jobType || null,
                status: null,
                lastResult: null,
                lastRun: null,
                nextRun: null,
                retention: null,
                matchedVia: via,
                _repoId: b.repositoryId || null,
                backups: [blk],
            });
            out.totals.jobs += 1;
            out.totals.other += 1; // bagimsiz bolumlerin job durumu yoktur
            addTotals(blk, isDetached(b) ? 'rpSnapshot' : 'rpBackup');
        };
        const included = new Set();
        for (const b of types === 'replica' ? [] : backups.filter((x) => !matchedIds.has(x.jobId))) {
            if (vmMatch) {
                // VM filtresi modunda ölçüt içeriktir: evrende bu kayda zinciri olan makine var mı?
                if (!vmObjIndex?.has(b.id)) continue;
                included.add(b.id);
                pushOrphan(b, await backupBlock(b), 'VM adı eşleşmesi');
            } else if (trLower(b.name).includes(q)) {
                included.add(b.id);
                pushOrphan(b, await backupBlock(b), isDetached(b) ? 'snapshot/yedek adı' : 'yedek adı (job\'ı aktif listede yok)');
            }
        }

        // Adı eşleşmeyen snapshot/bağımsız yedekler: içerik yoklaması — makinelerinin
        // çoğunluğu müşteri adını taşıyorsa raporun parçasıdır (volume adı farklı olabilir)
        const probeCandidates = backups
            .filter((b) => isDetached(b) && !included.has(b.id) && !trLower(b.name).includes(q))
            .slice(0, 15);
        const tokens = matchTokens(q);
        // VM filtresi modunda içerik yoklamasına gerek yok — ön tarama zaten tüm yedekleri gezdi
        for (const b of (types === 'replica' || vmMatch) ? [] : probeCandidates) {
            const probe = await restGet(srv, auth, `/api/v1/backups/${encodeURIComponent(b.id)}/objects?limit=200`, 60000).catch(() => null);
            const objs = probe?.json?.data || [];
            if (!objs.length) continue;
            // 1) En güçlü sinyal: makineleri raporun eşleşen job'larındaki makinelerle
            //    aynı mı? (isim kalıbından bağımsız, kimlik bazlı — yanlış müşteri imkânsız)
            const overlap = objs.filter((o) => seenObj.has(o.id)).length;
            // 2) İkincil: makine adları sorgu parçalarından birini taşıyor mu?
            const nameHits = objs.filter((o) => tokens.some((t) => trLower(o.name).includes(t))).length;
            if (overlap / objs.length >= 0.3) {
                pushOrphan(b, await backupBlock(b), `makine eşleşmesi (${overlap}/${objs.length} raporla ortak)`);
            } else if (nameHits / objs.length >= 0.3) {
                pushOrphan(b, await backupBlock(b), `içerik eşleşmesi (${nameHits}/${objs.length} makine adı)`);
            }
        }

        // Depo adı ve silinemezlik bilgisini job'lara işle
        for (const job of out.jobs) {
            if (job._repoId) {
                const info = await repoInfo(job._repoId);
                if (info) {
                    job.policy = job.policy || {};
                    if (info.name) job.policy.repository = info.name;
                    if (info.immutability) job.policy.immutability = info.immutability;
                } else if (job.retention) {
                    // Depo REST'te yok = storage array snapshot pseudo-deposu.
                    // Snapshot silinemezliği job ayarında var ama VBR 13.0.1 REST API
                    // bu alanı dışarı vermiyor — dürüstçe belirt.
                    job.policy = job.policy || {};
                    job.policy.immutability = 'Konsolda tanımlı olabilir (VBR API bu ayarı raporlamıyor)';
                }
            }
            delete job._repoId;
        }

        // Adı eşleşen ama eşleşen job'lara bağlı olmayan replikalar
        const orphanReplicas = types === 'backup' ? [] : replicas.filter((r) => !matchedIds.has(r.jobId)
            && (vmMatch ? !!repMatchIds && repMatchIds.has(r.id) : trLower(r.name || '').includes(q)));
        if (orphanReplicas.length) {
            const blk = await replicaBlock(orphanReplicas);
            if (!vmMatch || blk.vms.length) {
                out.jobs.push({
                    name: 'Replikalar (ad eşleşmesi)',
                    kind: 'Replikasyon',
                    type: null,
                    status: null,
                    lastResult: null,
                    lastRun: null,
                    nextRun: null,
                    retention: null,
                    matchedVia: vmMatch ? 'VM filtresi' : 'replika adı',
                    backups: [blk],
                });
                out.totals.jobs += 1;
                addTotals(blk, 'rpReplica');
            }
        }

        // --- Koruma Durumu (son N gün): aktif makine başına son yedek/replika ---
        if (days) {
            const cutoffP = Date.now() - days * 86400000;
            const prot = new Map(); // makine adı (küçük harf) -> kayıt
            for (const job of out.jobs) {
                for (const b of job.backups || []) {
                    const isRep = job.kind === 'Replikasyon';
                    for (const v of b.vms) {
                        const clean = String(v.name).replace(/ \([^)]*\)$/, '').replace(/[_-][Rr]ep(lica)?$/, '');
                        const key = trLower(clean);
                        const e = prot.get(key) || { name: clean, lastBackup: null, lastReplica: null, active: false };
                        if (v.active) e.active = true;
                        if (isRep) {
                            if (v.newest && (!e.lastReplica || v.newest > e.lastReplica)) e.lastReplica = v.newest;
                        } else if (v.newest && (!e.lastBackup || v.newest > e.lastBackup)) {
                            e.lastBackup = v.newest;
                        }
                        prot.set(key, e);
                    }
                }
            }
            const rows = [...prot.values()].filter((e) => e.active).map((e) => ({
                name: e.name,
                lastBackup: e.lastBackup,
                backupOk: !!e.lastBackup && new Date(e.lastBackup).getTime() >= cutoffP,
                lastReplica: e.lastReplica,
                replicaOk: e.lastReplica ? new Date(e.lastReplica).getTime() >= cutoffP : null,
            })).sort((a, b) => a.name.localeCompare(b.name, 'tr'));
            const daily = [];
            for (let i = days - 1; i >= 0; i--) {
                const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
                daily.push({ date: d, backups: dayWin.backup[d] || 0, replicas: dayWin.replica[d] || 0 });
            }
            out.protection = {
                days,
                vms: rows,
                daily,
                summary: {
                    total: rows.length,
                    backupOk: rows.filter((r) => r.backupOk).length,
                    backupMiss: rows.filter((r) => !r.backupOk).length,
                    replicaOk: rows.filter((r) => r.replicaOk === true).length,
                    replicaMiss: rows.filter((r) => r.replicaOk === false).length,
                    noReplica: rows.filter((r) => r.replicaOk === null).length,
                },
                excludedStale: [...prot.values()].filter((e) => !e.active).length,
            };

            // Dönemli rapor yalnız dönemi anlatır: eski/silinmiş makineler ve tamamen
            // eskimiş bölümler (aylar önce kalkmış replikalar, bayat snapshot volümleri)
            // detaylardan ve toplamlardan çıkarılır — koruma tablosu asıl sonucu verir,
            // gizlenenler 'kapsam dışı' sayısında zaten görünür.
            let hiddenVms = 0;
            for (const job of out.jobs) {
                const kept = [];
                for (const b of job.backups || []) {
                    const act = b.vms.filter((v) => v.active);
                    if (!act.length) { hiddenVms += b.vms.length; continue; }
                    if (act.length !== b.vms.length) {
                        hiddenVms += b.vms.length - act.length;
                        b.vms = act;
                        b.totalRestorePoints = act.reduce((a, v) => a + (v.restorePoints || 0), 0);
                        b.newestPoint = act.map((v) => v.newest).filter(Boolean).sort().at(-1) || null;
                        b.oldestPoint = act.filter((v) => v.oldest).map((v) => v.oldest).sort()[0] || null;
                    }
                    b.activeCount = b.vms.length;
                    b.staleCount = 0;
                    kept.push(b);
                }
                job.backups = kept;
            }
            out.jobs = out.jobs.filter((j) => j.backups.length);
            if (hiddenVms) {
                out.trimmedNote = `Dönemli raporda ${hiddenVms} eski/silinmiş makine kaydı gizlendi (dönemsiz raporda görünürler).`;
            }
            // Toplamlar kalan bölümlerden yeniden kurulur
            const t2 = { jobs: 0, healthy: 0, warning: 0, failed: 0, other: 0, vms: 0, vmsActive: 0, vmsStale: 0, restorePoints: 0, rpBackup: 0, rpSnapshot: 0, rpReplica: 0 };
            const seen2 = new Set();
            for (const j of out.jobs) {
                t2.jobs += 1;
                if (j.lastResult === 'Success') t2.healthy += 1;
                else if (j.lastResult === 'Warning') t2.warning += 1;
                else if (j.lastResult === 'Failed') t2.failed += 1;
                else t2.other += 1;
                for (const b of j.backups) {
                    const isRep = j.kind === 'Replikasyon' || /^Replikalar/.test(b.name || '');
                    const kind = isRep ? 'rpReplica' : (j.kind === 'Storage Snapshot' ? 'rpSnapshot' : 'rpBackup');
                    t2.restorePoints += b.totalRestorePoints || 0;
                    t2[kind] += b.totalRestorePoints || 0;
                    for (const v of b.vms) {
                        const key = v.name ? trLower(v.name) : v.objId;
                        if (!seen2.has(key)) {
                            seen2.add(key);
                            t2.vms += 1;
                            t2.vmsActive += 1;
                        }
                    }
                }
            }
            out.totals = t2;
        }
    } catch (err) {
        out.error = String(err?.message || err);
    }
    return out;
}

// Rapor önbelleği: aynı müşteri için 10 dk içinde gelen istekler (ekran + Word + PDF)
// veriyi bir kez toplar — VBR'a üç kez yüklenmeyiz, dışa aktarma anında iner
const REPORT_CACHE_MS = 10 * 60 * 1000;
const reportCache = new Map(); // q -> { ts, promise }

export function customerReport(name, days, types = 'all', vms = null, folder = null) {
    const vmSpec = String(vms || '').trim() || null;
    const folderSpec = String(folder || '').trim() || null;
    const q = trLower(name).trim() + '|' + (days || 0) + '|' + types + '|' + (vmSpec ? trLower(vmSpec) : '')
        + '|' + (folderSpec ? trLower(folderSpec) : '');
    const hit = reportCache.get(q);
    if (hit && Date.now() - hit.ts < REPORT_CACHE_MS) return hit.promise;

    const promise = (async () => {
        const servers = listServers().filter((srv) => !srv.disabled);
        const qName = trLower(name).trim();
        const sections = await Promise.all(servers.map((srv) => customerReportForServer(srv, qName, days, types, vmSpec, folderSpec)));
        return {
            query: name,
            days: days || null,
            types,
            vmFilter: vmSpec,
            folder: folderSpec,
            generatedAt: new Date().toISOString(),
            servers: sections,
        };
    })();
    reportCache.set(q, { ts: Date.now(), promise });
    // Hatalı/kısmi sonuç önbellekte kalmasın — VBR kendine gelince tekrar deneme taze veri getirsin
    promise.then((rep) => {
        if (rep.servers.some((s) => s.error)) reportCache.delete(q);
    }).catch(() => reportCache.delete(q));
    return promise;
}

// Rapor araması için ad önerileri: job adları + müşteri öneki (ilk ayraçtan öncesi)
export function suggestNames(q) {
    const ql = trLower(q);
    const set = new Set();
    for (const s of latest.servers || []) {
        for (const j of s.jobList || []) {
            if (!j.name) continue;
            set.add(j.name);
            const prefix = j.name.split(/[-_ ]/)[0];
            if (prefix && prefix.length >= 3) set.add(prefix);
        }
    }
    return [...set]
        .filter((n) => trLower(n).includes(ql))
        .sort((a, b) => a.localeCompare(b, 'tr'))
        .slice(0, 12);
}

// AI özeti için kompakt, insan-okur veri (Intelligence'a prompt içinde gönderilir)
export function summaryForDigest() {
    const lines = [];
    for (const s of latest.servers) {
        if (s.error) {
            lines.push(`${s.server}: ERİŞİLEMİYOR (${s.error})`);
            continue;
        }
        lines.push(`${s.server}: ${s.jobs.total} job (${s.jobs.disabled} devre dışı); `
            + `son ${s.sessions.windowHours}s: ${s.sessions.success} başarılı, ${s.sessions.warning} uyarı, ${s.sessions.failed} başarısız`);
        for (const f of s.failedJobs || []) lines.push(`  BAŞARISIZ: ${f.name} — ${f.message}`);
        for (const w of s.warningJobs || []) lines.push(`  UYARI: ${w.name} — ${w.message}`);
        for (const j of s.staleJobs || []) lines.push(`  ÇALIŞMAMIŞ: ${j.name} (son: ${j.lastRun})`);
        for (const r of s.repositories || []) {
            if (r.usedPct != null) lines.push(`  Depo ${r.name}: %${r.usedPct} dolu, ${r.freeGB} GB boş`);
        }
        if (s.malware?.count) lines.push(`  MALWARE TESPİTİ: ${s.malware.count} olay!`);
    }
    return lines.join('\n');
}
