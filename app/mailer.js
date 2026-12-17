// Zamanlanmış e-posta raporları: müşteri + dönem + saat + alıcılar.
// SMTP ayarları .env'den gelir (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS,
// SMTP_SECURE, MAIL_FROM). Rapor PDF olarak eklenir, gövdede kısa özet olur.
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import nodemailer from 'nodemailer';
import { simpleJobReport } from './monitor.js';
import { simpleReportToPdf } from './report-export.js';

const MAIL_FILE = process.env.MAILREPORTS_FILE || '/web/data/mailreports.json';
const MAILCFG_FILE = process.env.MAILCONFIG_FILE || '/web/data/mailconfig.json';

let mailCfg = {};
try {
    mailCfg = JSON.parse(fs.readFileSync(MAILCFG_FILE, 'utf8')) || {};
} catch { /* ilk çalıştırma */ }

function cfgVal(k, envK) {
    return (mailCfg[k] !== undefined && mailCfg[k] !== '') ? mailCfg[k] : process.env[envK];
}

// Arayüze dönen görünüm — parola asla dönmez
export function getMailConfig() {
    return {
        host: cfgVal('host', 'SMTP_HOST') || '',
        port: Number(cfgVal('port', 'SMTP_PORT') || 587),
        user: cfgVal('user', 'SMTP_USER') || '',
        hasPass: Boolean(cfgVal('pass', 'SMTP_PASS')),
        secure: String(cfgVal('secure', 'SMTP_SECURE')) === 'true',
        from: cfgVal('from', 'MAIL_FROM') || '',
        configured: Boolean((cfgVal('host', 'SMTP_HOST') || '') && (cfgVal('from', 'MAIL_FROM') || '')),
    };
}

export function setMailConfig({ host, port, user, pass, secure, from }) {
    mailCfg = {
        host: String(host || '').trim(),
        port: Number(port) || 587,
        user: String(user || '').trim(),
        // Boş bırakılan parola alanı mevcut parolayı korur
        pass: pass ? String(pass) : (mailCfg.pass || ''),
        secure: secure === true || secure === 'true',
        from: String(from || '').trim(),
    };
    fs.mkdirSync(path.dirname(MAILCFG_FILE), { recursive: true });
    fs.writeFileSync(MAILCFG_FILE, JSON.stringify(mailCfg, null, 2), { mode: 0o600 });
}

let entries = [];
try {
    const saved = JSON.parse(fs.readFileSync(MAIL_FILE, 'utf8'));
    if (Array.isArray(saved)) entries = saved;
} catch { /* ilk çalıştırma */ }

function persist() {
    try {
        fs.mkdirSync(path.dirname(MAIL_FILE), { recursive: true });
        fs.writeFileSync(MAIL_FILE, JSON.stringify(entries, null, 2), { mode: 0o600 });
    } catch (err) {
        console.error('mailreports persist failed:', err?.message || err);
    }
}

export function mailConfigured() {
    return getMailConfig().configured;
}

function transport() {
    const c = getMailConfig();
    return nodemailer.createTransport({
        host: c.host,
        port: c.port,
        secure: c.secure,
        auth: c.user ? { user: c.user, pass: String(cfgVal('pass', 'SMTP_PASS') || '') } : undefined,
        tls: { rejectUnauthorized: false },
        connectionTimeout: 20000,
        greetingTimeout: 20000,
    });
}

// nodemailer hatalarını yöneticinin doğrudan aksiyon alabileceği Türkçe metne çevirir
function smtpErrText(err) {
    const code = err?.code || '';
    const host = getMailConfig().host;
    if (code === 'EDNS' || code === 'EAI_AGAIN' || code === 'ENOTFOUND') {
        return `Sunucu adı çözümlenemedi (DNS): "${host}" — adı kontrol edin; kısa ad yerine tam alan adı (FQDN) veya IP deneyin.`;
    }
    if (code === 'ECONNREFUSED') {
        return `Bağlantı reddedildi: ${host} — port kapalı ya da SMTP servisi bu portu dinlemiyor.`;
    }
    if (code === 'ETIMEDOUT' || code === 'ESOCKET' || code === 'ECONNECTION' || /timeout/i.test(String(err?.message || ''))) {
        return `Bağlantı kurulamadı (zaman aşımı): ${host} — güvenlik duvarının Sbee sunucusundan (10.11.18.110) bu porta erişime izin verdiğini kontrol edin.`;
    }
    if (code === 'EAUTH') {
        return 'Kimlik doğrulama başarısız — kullanıcı adı ve parolayı kontrol edin.' + (err?.response ? ` Sunucu yanıtı: ${err.response}` : '');
    }
    let m = String(err?.message || err);
    if (err?.response && !m.includes(err.response)) m += ' — sunucu yanıtı: ' + err.response;
    return m;
}

// SMTP bağlantı + isteğe bağlı test maili. Rapor üretmeden hızlıca doğrular.
export async function testSmtp(to) {
    if (!mailConfigured()) {
        throw new Error('SMTP yapılandırılmamış — önce formu doldurup kaydedin.');
    }
    const t = transport();
    try {
        await t.verify();
    } catch (err) {
        throw new Error('Bağlantı testi başarısız: ' + smtpErrText(err));
    }
    const addr = String(to || '').trim();
    if (!addr) return { verified: true, sent: false };
    try {
        await t.sendMail({
            from: getMailConfig().from,
            to: addr,
            subject: `Sbee SMTP testi (${trDate()})`,
            html: '<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px">'
                + '<p>Bu bir <b>Siaflex Sbee</b> SMTP test iletisidir.</p>'
                + '<p>Bu maili aldıysanız gönderim ayarları çalışıyor demektir; zamanlanmış raporlar da aynı yoldan gönderilecek. 🐝</p></div>',
        });
    } catch (err) {
        throw new Error('Bağlantı kuruldu ancak gönderim başarısız: ' + smtpErrText(err));
    }
    return { verified: true, sent: true, to: addr };
}

export function listMailReports() {
    return entries;
}

// Giriş doğrulama hem kayıtlı zamanlamada hem anlık (kaydetmeyen) gönderimde ortak
export function normalizeMailEntry({ query, days, to, hour, types, vms, folder }) {
    const entry = {
        id: 'mr-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
        query: String(query).trim(),
        days: Number(days) >= 1 && Number(days) <= 90 ? Number(days) : 7,
        to: (Array.isArray(to) ? to : String(to).split(/[,;\s]+/)).map((s) => s.trim()).filter(Boolean),
        hour: Number(hour) >= 0 && Number(hour) <= 23 ? Number(hour) : 8,
        types: ['backup', 'replica'].includes(types) ? types : 'all',
        // Ortak job'ı paylaşan müşteriler makine adı deseniyle ayrılır (örn. "musteri1-*, depo")
        vms: String(vms || '').trim().slice(0, 300) || null,
        // Veeam ONE tarzı kapsam: vCenter klasör adı (örn. folder başına bir müşteri)
        folder: String(folder || '').trim().slice(0, 200) || null,
        enabled: true,
        lastSentDay: null,
        lastResult: null,
    };
    if (!entry.query || entry.query.length < 2) throw new Error('Müşteri adı gerekli.');
    if (!entry.to.length) throw new Error('En az bir alıcı e-posta adresi gerekli.');
    return entry;
}

export function addMailReport(body) {
    const entry = normalizeMailEntry(body);
    entries.push(entry);
    persist();
    return entry;
}

// Zamanlamayı silmeden durdur/sürdür (Veeam ONE'daki Enable/Disable karşılığı)
export function setMailReportEnabled(id, enabled) {
    const e = entries.find((x) => x.id === id);
    if (!e) return false;
    e.enabled = enabled !== false;
    persist();
    return true;
}

export function deleteMailReport(id) {
    const i = entries.findIndex((e) => e.id === id);
    if (i === -1) return false;
    entries.splice(i, 1);
    persist();
    return true;
}

function trToday() {
    // Europe/Istanbul gün ve saat ('sv-SE' → YYYY-MM-DD HH:mm:ss biçimi verir)
    const s = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Istanbul' });
    return { day: s.slice(0, 10), hour: Number(s.slice(11, 13)) };
}

function trDate() {
    return new Date().toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' });
}

function pdfBuffer(rep) {
    return new Promise((resolve, reject) => {
        const pt = new PassThrough();
        const chunks = [];
        pt.on('data', (c) => chunks.push(c));
        pt.on('end', () => resolve(Buffer.concat(chunks)));
        pt.on('error', reject);
        simpleReportToPdf(rep, pt);
    });
}

export async function sendReportMail(entry) {
    try {
        await sendReportMailCore(entry);
    } catch (err) {
        const msg = smtpErrText(err);
        const stored = entries.find((e) => e.id === entry.id);
        if (stored) {
            stored.lastResult = 'Hata: ' + msg;
            persist();
        }
        throw new Error(msg);
    }
}

// Küçük HTML kaçışı — makine/job adları gövdeye ham yazılmasın
function esc(s) {
    return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

async function sendReportMailCore(entry) {
    if (!mailConfigured()) {
        throw new Error('SMTP yapılandırılmamış — Ayarlar → E-posta Raporları sekmesindeki SMTP formunu doldurup kaydedin.');
    }
    // Zamanlanmış rapor SADE tutulur: dönemde çalışan job koşuları,
    // makine adı + Success/Warning/Failed. Detaylı envanter raporu web ekranında.
    const rep = await simpleJobReport(entry.query, entry.days || 1, entry.types || 'all', entry.vms || null, entry.folder || null);
    if (!rep.servers.length) {
        throw new Error('Rapor üretecek etkin VBR sunucusu yok; rapor gönderilmedi.');
    }
    if (rep.servers.every((s) => s.error)) {
        throw new Error('Hiçbir Veeam sunucusuna erişilemedi; rapor gönderilmedi.');
    }
    // Veri boşsa ve bunun nedeni erişim/okuma sorunu olabilecekse yanıltıcı
    // "koşu bulunamadı" maili GÖNDERİLMEZ — kayda hata düşülür. Sorunlar
    // müşteri mailine hiçbir biçimde yazılmaz, yalnız loglanır.
    if (!rep.vms.length && (rep.errorServers.length || rep.hadFetchIssues)) {
        throw new Error(`Rapor verisi alınamadı (${rep.errorServers.length ? 'erişilemeyen sunucu: ' + rep.errorServers.join(', ') : 'görev listeleri okunamadı'}); eksik rapor gönderilmedi.`);
    }
    if (rep.errorServers.length || rep.warnings.length) {
        console.warn(`rapor maili (${entry.query}): müşteri çıktısına yazılmayan sorunlar:`,
            [...rep.errorServers.map((s) => s + ' erişilemedi'), ...rep.warnings].join(' | '));
    }
    const buf = await pdfBuffer(rep);

    const resColor = (r) => (r === 'Success' ? '#1D9E54' : r === 'Warning' ? '#D97706' : r === 'Failed' ? '#DC2626' : r === 'Çalışıyor' ? '#2563EB' : '#6B7480');
    const showB = (rep.types || 'all') !== 'replica';
    const showR = (rep.types || 'all') !== 'backup';
    const fmtDay = (d) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
    const fmtHm = (iso) => String(iso || '').slice(11, 16);
    const cellStyle = 'padding:5px 8px;border-bottom:1px solid #EEF1F3';
    // Tür başına pivot tablo: satır = makine, sütun = gün, hücre = o günün
    // en güncel sonucu (+saat). Veeam ONE günlük durum görünümü gibi.
    const kindTable = (kind, label) => {
        const sum = rep.summary[kind];
        if (!sum || !sum.total) return '';
        const cols = (rep.pivotDays || []).filter((d) => rep.vms.some((v) => v[kind] && v[kind][d]));
        if (!cols.length) return '';
        const sumLine = `${sum.total} makine — <span style="color:#1D9E54">${sum.ok} Success</span>`
            + (sum.warn ? ` · <span style="color:#D97706">${sum.warn} Warning</span>` : '')
            + (sum.fail ? ` · <span style="color:#DC2626">${sum.fail} Failed</span>` : '')
            + (sum.running ? ` · <span style="color:#2563EB">${sum.running} çalışıyor</span>` : '');
        const head = `<tr><th style="text-align:left;${cellStyle};border-bottom:2px solid #333333">Makine</th>`
            + cols.map((d) => `<th style="text-align:center;${cellStyle};border-bottom:2px solid #333333;white-space:nowrap">${fmtDay(d)}</th>`).join('') + '</tr>';
        const rows = rep.vms.filter((v) => v[kind] && Object.keys(v[kind]).length).map((v) => {
            const tds = cols.map((d) => {
                const c = v[kind][d];
                if (!c) return `<td style="${cellStyle};text-align:center;color:#C3C8CD">—</td>`;
                return `<td style="${cellStyle};text-align:center;white-space:nowrap">`
                    + `<span style="font-weight:600;color:${resColor(c.result)}">${esc(c.result)}</span>`
                    + (c.time ? `<br><span style="color:#9AA0A6;font-size:11px">${esc(fmtHm(c.time))}</span>` : '')
                    + '</td>';
            }).join('');
            return `<tr><td style="${cellStyle}">${esc(v.name)}</td>${tds}</tr>`;
        }).join('');
        return `<h3 style="margin:14px 0 2px">${label}</h3>`
            + `<p style="margin:0 0 6px;font-size:13px">${sumLine}</p>`
            + `<table style="width:100%;border-collapse:collapse;font-size:13px">${head}${rows}</table>`;
    };
    const emptyText = rep.running
        ? 'Yedekleme görevi şu an çalışıyor; henüz tamamlanmış makine sonucu oluşmadı.'
        : `Son ${rep.days} günde bu müşteriyle eşleşen job koşusu bulunamadı.`;
    const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#222222;max-width:720px">`
        + `<h2 style="margin:0 0 4px">${esc(entry.query)} — Son ${rep.days} Gün Yedekleme Sonuçları</h2>`
        + `<p style="color:#777777;margin:0 0 10px">${trDate()} · Siaflex Sbee</p>`
        + (rep.running ? `<p style="margin:0 0 8px;color:#2563EB">⏳ Yedekleme görevi şu an çalışıyor — bitmemiş makineler "Çalışıyor" olarak işaretlidir.</p>` : '')
        + (rep.daysTrimmed ? `<p style="margin:0 0 8px;color:#9AA0A6;font-size:12px">Tablo dönemin son 10 gününü gösterir.</p>` : '')
        + (rep.vms.length
            ? (showB ? kindTable('backup', 'Backup') : '') + (showR ? kindTable('replica', 'Replikasyon') : '')
            : `<p style="color:#6B7480">${emptyText}</p>`)
        + `<p style="color:#9AA0A6;font-size:12px;margin-top:14px">Aynı içerik ekte PDF olarak da vardır.</p></div>`;

    await transport().sendMail({
        from: getMailConfig().from,
        to: entry.to.join(', '),
        subject: `${entry.query} — Son ${rep.days} Gün Yedekleme Sonuçları (${trDate()})`,
        html,
        attachments: [{
            filename: `rapor-${entry.query.replace(/[^\w-]+/g, '-')}-${new Date().toISOString().slice(0, 10)}.pdf`,
            content: buf,
            contentType: 'application/pdf',
        }],
    });

    const stored = entries.find((e) => e.id === entry.id);
    if (stored) {
        stored.lastSentDay = trToday().day;
        stored.lastResult = 'Gönderildi: ' + new Date().toISOString();
        persist();
    }
}

export function startMailScheduler() {
    // Uzun süren bir gönderim 10 dk'lık sonraki turla üst üste binmesin:
    // lastSentDay ancak başarılı gönderimden sonra yazıldığından, korumasız
    // iki tur aynı raporu iki kez gönderebilirdi
    let busy = false;
    const tick = async () => {
        if (busy) return;
        busy = true;
        try {
            await tickOnce();
        } finally {
            busy = false;
        }
    };
    const tickOnce = async () => {
        if (!mailConfigured() || !entries.length) return;
        const { day, hour } = trToday();
        for (const e of entries) {
            if (!e.enabled || Number(e.hour) !== hour || e.lastSentDay === day) continue;
            try {
                await sendReportMail(e);
                console.log(`e-posta raporu gönderildi: ${e.query} → ${e.to.join(', ')}`);
            } catch (err) {
                e.lastResult = 'Hata: ' + String(err?.message || err);
                persist();
                console.error(`e-posta raporu gönderilemedi (${e.query}):`, err?.message || err);
            }
        }
    };
    const timer = setInterval(tick, 10 * 60 * 1000);
    timer.unref?.();
    console.log('e-posta zamanlayıcısı başladı (10 dk aralıkla kontrol)');
}
