// SchoolShield — FCM Push Sender (Firestore version)
// kv collection se fcmTriggers padhta hai, push bhejta hai, phir trigger delete karta hai.
const crypto = require('crypto');

const PROJECT_ID = 'school-shield-df230';
const DOCS = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const MAX_AGE_MS = 2 * 60 * 60 * 1000; // isse purane alerts nahi bheje jayenge

const norm = (s) => String(s == null ? '' : s).replace(/^SCH_/, '');
const safeKey = (s) => String(s).replace(/[^a-zA-Z0-9]/g, '_');
let accessToken;

async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  });
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` })
  });
  const data = await r.json();
  if (!data.access_token) throw new Error('Access token nahi mila: ' + JSON.stringify(data));
  return data.access_token;
}

async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  if (r.status === 404 && method === 'GET') return null;
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
  return r.json();
}

async function queryEq(collectionId, field, value) {
  const rows = await api('POST', DOCS + ':runQuery', {
    structuredQuery: {
      from: [{ collectionId }],
      where: { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: { stringValue: value } } },
      limit: 200
    }
  });
  return rows.filter((x) => x.document).map((x) => x.document);
}

const str = (doc, f) => doc?.fields?.[f]?.stringValue || '';
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

async function kvValue(docId) {
  const doc = await api('GET', `${DOCS}/kv/${encodeURIComponent(docId)}`);
  return doc ? parse(str(doc, 'v')) : null;
}

// Student ke parent ke token keys (app phone ya username se token save karta hai)
async function parentKeys(sid, studentId, parentPhone) {
  const keys = new Set();
  if (parentPhone) keys.add(safeKey(parentPhone));
  if (studentId) {
    for (const u of await queryEq('users', 'studentId', String(studentId))) {
      if (norm(str(u, 'schoolId')) !== sid || str(u, 'role') !== 'parent') continue;
      const acc = parse(str(u, 'acc')) || {};
      [acc.phone, str(u, 'username')].filter(Boolean).forEach((k) => keys.add(safeKey(k)));
    }
    const st = (await studentList(sid)).find((s) => String(s.id) === String(studentId));
    if (st?.parentPhone) keys.add(safeKey(st.parentPhone));
  }
  return [...keys];
}

// Fees wale staff ke token (sirf diye gaye role, sirf usi school ke)
async function staffKeys(sid, roles) {
  const keys = new Set();
  const eq = (field, value) => ({ fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: { stringValue: value } } });
  for (const role of roles) {
    for (const school of [sid, 'SCH_' + sid]) {
      const rows = await api('POST', DOCS + ':runQuery', {
        structuredQuery: { from: [{ collectionId: 'users' }], where: { compositeFilter: { op: 'AND', filters: [eq('schoolId', school), eq('role', role)] } } }
      });
      for (const u of rows.filter((x) => x.document).map((x) => x.document)) {
        if (u.fields?.active?.booleanValue === false) continue;
        const acc = parse(str(u, 'acc')) || {};
        [acc.phone, str(u, 'username')].filter(Boolean).forEach((k) => keys.add(safeKey(k)));
      }
    }
  }
  return [...keys];
}

async function tokensFor(t, sid) {
  const all = (await kvValue(`S_${encodeURIComponent(sid)}__fcmTokens`)) || {};
  if (Array.isArray(t.forStaff)) {
    return [...new Set((await staffKeys(sid, t.forStaff)).map((k) => all[k]?.token).filter(Boolean))];
  }
  const studentId = t.studentId || t.forStudentId;
  if (studentId === 'ALL' || t.isAll) return [...new Set(Object.values(all).map((v) => v?.token).filter(Boolean))];
  if (t.forEmployee) return [];
  const keys = await parentKeys(sid, studentId, t.parentPhone);
  return [...new Set(keys.map((k) => all[k]?.token).filter(Boolean))];
}

async function send(token, t) {
  const title = t.title || (t.isPanic || t.type === 'PANIC' ? '🚨 SchoolShield Alert' : 'SchoolShield');
  const body = t.body || t.message || 'You have a new alert';
  try {
    await api('POST', `https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`, {
      message: {
        token,
        notification: { title, body },
        webpush: { headers: { Urgency: 'high' }, notification: { icon: '/icon-192.png', badge: '/icon-192.png' }, fcm_options: { link: 'https://schoolshield.pro/app.html' } },
        data: { alertId: String(t.id || ''), type: String(t.type || '') }
      }
    });
    console.log('  sent');
  } catch (e) {
    console.log('  send failed:', e.message);
  }
}

// Students ab har ek ke alag document mein hain; purani ek list bhi padhi jati hai
async function studentList(sid) {
  const v = await kvValue(`S_${encodeURIComponent(sid)}__students`);
  const byId = new Map();
  const add = (x) => Object.values((typeof x === 'string' ? parse(x) : x) || {}).filter(Boolean).forEach((s) => byId.set(String(s.id), s));
  add(v);
  const eq = (field, value) => ({ fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: { stringValue: value } } });
  const rows = await api('POST', DOCS + ':runQuery', {
    structuredQuery: { from: [{ collectionId: 'kv' }], where: { compositeFilter: { op: 'AND', filters: [eq('sid', sid), eq('k', 'students_s')] } } }
  });
  rows.filter((x) => x.document).forEach((x) => add(parse(str(x.document, 'v'))));
  return [...byId.values()];
}

// 10 digit number ke aage 91 lagata hai; galat number chhod deta hai
function waNumber(phone) {
  const d = String(phone || '').replace(/\D/g, '').replace(/^0+/, '');
  if (d.length === 10) return '91' + d;
  return d.length === 12 && d.startsWith('91') ? d : null;
}

// WhatsApp sirf PANIC alert par (har message ka paisa lagta hai)
async function sendWhatsApp(t, sid) {
  const { WA_TOKEN, WA_PHONE_ID, WA_TEMPLATE = 'panic_alert' } = process.env;
  if (!WA_TOKEN || !WA_PHONE_ID || t.type !== 'PANIC') return;

  let phones = [t.parentPhone];
  if (t.studentId === 'ALL') phones = (await studentList(sid)).map((s) => s.parentPhone);
  else if (!t.parentPhone && t.studentId) {
    phones = (await studentList(sid)).filter((s) => String(s.id) === String(t.studentId)).map((s) => s.parentPhone);
  }
  const numbers = [...new Set(phones.map(waNumber).filter(Boolean))];
  const text = String(t.message || 'Emergency alert').replace(/\s+/g, ' ').slice(0, 500);

  let ok = 0;
  for (const to of numbers) {
    try {
      const r = await fetch(`https://graph.facebook.com/v23.0/${WA_PHONE_ID}/messages`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + WA_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to,
          type: 'template',
          template: { name: WA_TEMPLATE, language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text }] }] }
        })
      });
      if (r.ok) ok++;
      else console.log('  WhatsApp failed, code:', (await r.json()).error?.code); // number log me nahi chhapte
    } catch (e) {
      console.log('  WhatsApp error:', e.message);
    }
  }
  console.log(`  WhatsApp: ${ok}/${numbers.length}`);
}

async function processOnce() {
  for (const doc of await queryEq('kv', 'k', 'fcmTriggers')) {
    const url = `https://firestore.googleapis.com/v1/${doc.name}`;
    try {
      const t = parse(str(doc, 'v'));
      if (t && !t.processed && Date.now() - (t.triggeredAt || 0) < MAX_AGE_MS) {
        const sid = norm(t.schoolId || str(doc, 'sid'));
        const tokens = sid && sid !== '_g' ? await tokensFor(t, sid) : [];
        console.log(`Trigger ${str(doc, 'id')} (${t.type}) -> ${tokens.length} device(s)`);
        for (const token of tokens) await send(token, t);
        if (sid && sid !== '_g') await sendWhatsApp(t, sid);
      }
      await api('DELETE', url);
    } catch (e) {
      console.log('Trigger error:', e.message);
    }
  }
}

async function main() {
  const sa = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!sa) throw new Error('FIREBASE_SERVICE_ACCOUNT secret missing hai');
  accessToken = await getAccessToken(JSON.parse(sa));
  const end = Date.now() + 4.5 * 60 * 1000;
  do {
    try { await processOnce(); } catch (e) { console.log('Poll error:', e.message); }
    await new Promise((r) => setTimeout(r, 15000));
  } while (Date.now() < end);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { processOnce };
