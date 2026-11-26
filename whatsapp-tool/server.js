/**
 * Shray WhatsApp Tool — local helper for WhatsApp Business.
 *
 * - Links to your WhatsApp (Business) app via QR code, like WhatsApp Web.
 * - Lists your groups and exports their members to CSV.
 * - Sends personalised, paced messages (optionally with an image/PDF) to a CSV
 *   of contacts, with a daily cap, random delays and an opt-out list.
 *
 * Runs only on your own computer: http://localhost:3030
 */
const path = require('path');
const fs = require('fs');
const express = require('express');
const QRCode = require('qrcode');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');

const PORT = Number(process.env.PORT) || 3030;
const DEFAULT_COUNTRY_CODE = (process.env.DEFAULT_COUNTRY_CODE || '91').replace(/\D/g, '');
const DATA_DIR = path.join(__dirname, 'data');
const OPTOUT_FILE = path.join(DATA_DIR, 'optout.json');
const SENT_LOG = path.join(DATA_DIR, 'sent-log.csv');
const OPTOUT_WORDS = ['STOP', 'UNSUBSCRIBE', 'OPT OUT', 'OPTOUT'];

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------- helpers
const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (rows, headers) =>
  [headers.join(','), ...rows.map((r) => headers.map((h) => csvCell(r[h])).join(','))].join('\n');

const today = () => new Date().toISOString().slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(min + Math.random() * (max - min + 1));

function normalisePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1); // local trunk prefix, e.g. 098...
  if (d.length === 10 && DEFAULT_COUNTRY_CODE) d = DEFAULT_COUNTRY_CODE + d;
  return d.length >= 8 && d.length <= 15 ? d : null;
}

function loadOptouts() {
  try { return new Set(JSON.parse(fs.readFileSync(OPTOUT_FILE, 'utf8'))); } catch { return new Set(); }
}
function saveOptouts(set) {
  fs.writeFileSync(OPTOUT_FILE, JSON.stringify([...set].sort(), null, 2));
}

function sentToday() {
  try {
    const t = today();
    return fs.readFileSync(SENT_LOG, 'utf8').split('\n').filter((l) => l.startsWith(t) && l.includes(',sent,')).length;
  } catch { return 0; }
}
function logSend(phone, name, status, note = '') {
  if (!fs.existsSync(SENT_LOG)) fs.writeFileSync(SENT_LOG, 'timestamp,phone,name,status,note\n');
  fs.appendFileSync(SENT_LOG, [new Date().toISOString(), phone, name, status, note].map(csvCell).join(',') + '\n');
}

/** Replace {column} placeholders with values from the contact row (case-insensitive). */
function personalise(template, row) {
  const lower = Object.fromEntries(Object.entries(row).map(([k, v]) => [k.trim().toLowerCase(), v]));
  if (!lower.first_name && lower.name) lower.first_name = String(lower.name).trim().split(/\s+/)[0].replace(/[,.;]+$/, '');
  return template.replace(/\{([\w ]+)\}/g, (m, key) => {
    const v = lower[key.trim().toLowerCase()];
    return v != null && String(v).trim() !== '' ? String(v).trim() : (key.toLowerCase().includes('name') ? 'there' : '');
  });
}

// ---------------------------------------------------------------- live events (SSE)
const listeners = new Set();
function emit(type, payload = {}) {
  const msg = `data: ${JSON.stringify({ type, ...payload })}\n\n`;
  for (const res of listeners) res.write(msg);
}
const log = (text, level = 'info') => { console.log(`[${level}] ${text}`); emit('log', { text, level, at: Date.now() }); };

// ---------------------------------------------------------------- WhatsApp client
const state = { status: 'starting', qr: null, me: null };
function setStatus(status, extra = {}) { Object.assign(state, { status }, extra); emit('status', state); }

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: path.join(__dirname, '.wwebjs_auth') }),
  puppeteer: {
    headless: true,
    executablePath: process.env.CHROME_PATH || undefined,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  },
});

client.on('qr', async (qr) => {
  setStatus('qr', { qr: await QRCode.toDataURL(qr, { margin: 1, width: 280 }) });
  log('Scan the QR code with WhatsApp Business → Linked devices.');
});
client.on('authenticated', () => setStatus('authenticating', { qr: null }));
client.on('auth_failure', (m) => { setStatus('error', { qr: null }); log(`Login failed: ${m}`, 'error'); });
client.on('ready', () => {
  const info = client.info || {};
  setStatus('ready', { qr: null, me: { name: info.pushname, phone: info.wid && info.wid.user } });
  log(`Connected as ${info.pushname || ''} (+${info.wid && info.wid.user}).`, 'success');
});
client.on('disconnected', (reason) => { setStatus('disconnected', { qr: null, me: null }); log(`Disconnected: ${reason}`, 'error'); });

// Auto-handle opt-outs: anyone replying STOP is never messaged again.
client.on('message', async (msg) => {
  try {
    if (msg.from.endsWith('@g.us') || msg.fromMe) return;
    const text = (msg.body || '').trim().toUpperCase();
    if (!OPTOUT_WORDS.includes(text)) return;
    const contact = await msg.getContact();
    const phone = normalisePhone(contact.number || msg.from.split('@')[0]);
    if (!phone) return;
    const set = loadOptouts();
    if (!set.has(phone)) {
      set.add(phone); saveOptouts(set);
      await msg.reply('You have been unsubscribed and will not receive further messages from us. 🙏');
      log(`+${phone} opted out.`, 'warn');
      emit('optouts', { count: set.size });
    }
  } catch (e) { log(`Opt-out handler error: ${e.message}`, 'error'); }
});

client.initialize().catch((e) => { setStatus('error'); log(`Could not start WhatsApp: ${e.message}`, 'error'); });

const requireReady = (req, res, next) =>
  state.status === 'ready' ? next() : res.status(409).json({ error: 'WhatsApp is not connected yet. Scan the QR code first.' });

// ---------------------------------------------------------------- campaign runner
let campaign = null; // { running, stopRequested, total, done, sent, skipped, failed }

async function runCampaign({ contacts, template, minDelay, maxDelay, dailyCap, dryRun, media }) {
  const optouts = loadOptouts();
  const seen = new Set();
  campaign = { running: true, stopRequested: false, total: contacts.length, done: 0, sent: 0, skipped: 0, failed: 0, dryRun };
  emit('progress', campaign);
  log(`${dryRun ? 'DRY RUN — ' : ''}Campaign started: ${contacts.length} contacts, ${minDelay}-${maxDelay}s gaps, cap ${dailyCap}/day.`);

  const attachment = media ? new MessageMedia(media.mimetype, media.data, media.filename) : null;

  for (const row of contacts) {
    if (campaign.stopRequested) { log('Campaign stopped by you.', 'warn'); break; }
    const phone = normalisePhone(row.phone);
    let attempted = false;
    const name = row.name || row.first_name || '';
    const skip = (why) => { campaign.skipped++; logSend(phone || row.phone, name, 'skipped', why); log(`Skipped ${phone ? '+' + phone : row.phone} — ${why}`, 'warn'); };

    if (!phone) skip('invalid number');
    else if (seen.has(phone)) skip('duplicate');
    else if (optouts.has(phone)) skip('opted out');
    else if (!dryRun && sentToday() >= dailyCap) { log(`Daily cap of ${dailyCap} reached. Stopping — run again tomorrow.`, 'warn'); break; }
    else {
      seen.add(phone);
      const text = personalise(template, row);
      if (dryRun) {
        campaign.sent++;
        log(`[preview] +${phone}: ${text.slice(0, 120)}${text.length > 120 ? '…' : ''}`);
      } else {
        attempted = true;
        try {
          const numberId = await client.getNumberId(phone);
          if (!numberId) { skip('not on WhatsApp'); }
          else {
            if (attachment) await client.sendMessage(numberId._serialized, attachment, { caption: text });
            else await client.sendMessage(numberId._serialized, text);
            campaign.sent++; logSend(phone, name, 'sent');
            log(`Sent to ${name ? name + ' ' : ''}+${phone}`, 'success');
          }
        } catch (e) {
          campaign.failed++; logSend(phone, name, 'failed', e.message);
          log(`Failed +${phone}: ${e.message}`, 'error');
        }
      }
    }
    campaign.done++;
    emit('progress', campaign);

    const isLast = campaign.done >= campaign.total;
    if (!isLast && !campaign.stopRequested && attempted) {
      const wait = rand(minDelay, maxDelay);
      emit('progress', { ...campaign, waitingSeconds: wait });
      for (let s = 0; s < wait && !campaign.stopRequested; s++) await sleep(1000);
    }
  }
  campaign.running = false;
  emit('progress', campaign);
  log(`Campaign finished — sent ${campaign.sent}, skipped ${campaign.skipped}, failed ${campaign.failed}.`, 'success');
}

// ---------------------------------------------------------------- HTTP API
const app = express();
app.use(express.json({ limit: '20mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  listeners.add(res);
  res.write(`data: ${JSON.stringify({ type: 'status', ...state })}\n\n`);
  if (campaign) res.write(`data: ${JSON.stringify({ type: 'progress', ...campaign })}\n\n`);
  req.on('close', () => listeners.delete(res));
});

app.get('/api/status', (req, res) =>
  res.json({ ...state, sentToday: sentToday(), optouts: loadOptouts().size, campaign, defaultCountryCode: DEFAULT_COUNTRY_CODE }));

app.get('/api/groups', requireReady, async (req, res) => {
  try {
    const chats = await client.getChats();
    const groups = chats
      .filter((c) => c.isGroup)
      .map((g) => ({ id: g.id._serialized, name: g.name, members: (g.participants || []).length }))
      .sort((a, b) => a.name.localeCompare(b.name));
    res.json(groups);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/** Members of one or more groups, de-duplicated by phone number. */
async function collectMembers(groupIds) {
  const byKey = new Map();
  for (const gid of groupIds) {
    const chat = await client.getChatById(gid);
    if (!chat || !chat.isGroup) continue;
    const participants = chat.participants || [];

    // Newer WhatsApp versions hide numbers behind "LID" ids; resolve them where WhatsApp allows.
    const lids = participants.filter((p) => p.id.server === 'lid').map((p) => p.id._serialized);
    const lidToPhone = new Map();
    if (lids.length && typeof client.getContactLidAndPhone === 'function') {
      try {
        for (const r of await client.getContactLidAndPhone(lids)) if (r.pn) lidToPhone.set(r.lid, r.pn.split('@')[0]);
      } catch (e) { log(`Could not resolve hidden numbers in "${chat.name}": ${e.message}`, 'warn'); }
    }

    for (const p of participants) {
      const serial = p.id._serialized;
      const phone = p.id.server === 'lid' ? lidToPhone.get(serial) || '' : p.id.user;
      let name = '';
      try {
        const c = await client.getContactById(serial);
        name = c.name || c.pushname || c.verifiedName || '';
      } catch { /* ignore */ }
      const key = phone || serial;
      const existing = byKey.get(key);
      if (existing) { existing.groups += `; ${chat.name}`; continue; }
      byKey.set(key, {
        phone: phone ? `+${phone}` : '',
        name,
        is_admin: p.isAdmin || p.isSuperAdmin ? 'yes' : 'no',
        groups: chat.name,
        note: phone ? '' : 'number hidden by WhatsApp privacy',
      });
    }
  }
  return [...byKey.values()];
}

app.get('/api/export', requireReady, async (req, res) => {
  try {
    const ids = String(req.query.ids || '').split(',').filter(Boolean);
    if (!ids.length) return res.status(400).json({ error: 'Pick at least one group.' });
    log(`Exporting members of ${ids.length} group(s)…`);
    const rows = await collectMembers(ids);
    const hidden = rows.filter((r) => !r.phone).length;
    log(`Exported ${rows.length} unique members${hidden ? ` (${hidden} with hidden numbers)` : ''}.`, 'success');
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="whatsapp-group-contacts-${today()}.csv"` });
    res.send('﻿' + toCsv(rows, ['phone', 'name', 'is_admin', 'groups', 'note'])); // BOM so Excel opens UTF-8 names correctly
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/campaign', requireReady, (req, res) => {
  if (campaign && campaign.running) return res.status(409).json({ error: 'A campaign is already running.' });
  const { contacts, template, minDelay = 30, maxDelay = 90, dailyCap = 50, dryRun = false, media = null } = req.body || {};
  if (!Array.isArray(contacts) || !contacts.length) return res.status(400).json({ error: 'No contacts provided.' });
  if (!contacts.some((c) => c && c.phone)) return res.status(400).json({ error: 'Your CSV needs a "phone" column.' });
  if (!template || !template.trim()) return res.status(400).json({ error: 'Message is empty.' });
  const min = Math.max(10, Number(minDelay)), max = Math.max(min, Number(maxDelay));
  runCampaign({ contacts, template, minDelay: min, maxDelay: max, dailyCap: Math.max(1, Number(dailyCap)), dryRun: !!dryRun, media })
    .catch((e) => { log(`Campaign crashed: ${e.message}`, 'error'); if (campaign) campaign.running = false; emit('progress', campaign); });
  res.json({ ok: true });
});

app.post('/api/campaign/stop', (req, res) => {
  if (campaign && campaign.running) campaign.stopRequested = true;
  res.json({ ok: true });
});

app.get('/api/optouts', (req, res) => res.json([...loadOptouts()]));
app.post('/api/optouts', (req, res) => {
  const set = loadOptouts();
  for (const raw of [].concat(req.body.phones || [])) { const p = normalisePhone(raw); if (p) set.add(p); }
  saveOptouts(set); emit('optouts', { count: set.size }); res.json({ count: set.size });
});
app.get('/api/sent-log.csv', (req, res) =>
  fs.existsSync(SENT_LOG) ? res.download(SENT_LOG, 'sent-log.csv') : res.status(404).send('No messages sent yet.'));

app.post('/api/logout', async (req, res) => {
  try { await client.logout(); } catch { /* ignore */ }
  setStatus('disconnected', { me: null });
  res.json({ ok: true });
  setTimeout(() => client.initialize().catch(() => {}), 1500);
});

app.listen(PORT, '127.0.0.1', () => console.log(`\n  WhatsApp tool running →  http://localhost:${PORT}\n`));
