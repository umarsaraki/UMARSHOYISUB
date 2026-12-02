// UMARSHOYI-SUB — Telegram bot.
// The bot is only a thin front end: every action calls the SAME server functions the website uses (buy-data, buy-airtime, withdraw-create...),
// so prices, fees, cashback, PIN checks, limits and provider routing are always identical to the app.
// Customers never see provider names. Passwords, PINs and Share&Sell PINs typed in the chat are deleted right after they are read.
const TG = 'https://api.telegram.org/bot';
const STATE_TTL = 1800;          // an unfinished step is forgotten after 30 minutes
const IDLE_DAYS = 30;            // a chat that was not used for 30 days must log in again
const now = () => Math.floor(Date.now() / 1000);
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const N = (n) => '₦' + Number(n || 0).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const NETS = ['mtn', 'airtel', 'glo', '9mobile'];
const NETLABEL = { mtn: 'MTN', airtel: 'Airtel', glo: 'Glo', '9mobile': '9mobile' };
const PREFIX = {
  mtn: ['0803', '0806', '0703', '0706', '0813', '0814', '0816', '0810', '0903', '0906', '0913', '0916', '0704'],
  glo: ['0805', '0807', '0705', '0815', '0811', '0905', '0915'],
  airtel: ['0802', '0808', '0708', '0812', '0902', '0901', '0904', '0907', '0912'],
  '9mobile': ['0809', '0817', '0818', '0908', '0909'],
};
const normPhone = (t) => { const p = String(t || '').replace(/[\s()+\-]/g, ''); const q = /^234\d{10}$/.test(p) ? '0' + p.slice(3) : p; return /^0\d{10}$/.test(q) ? q : null; };
const detectNet = (phone) => { const pre = String(phone).slice(0, 4); for (const [n, l] of Object.entries(PREFIX)) if (l.includes(pre)) return n; return null; };

const B = (text, data) => ({ text, callback_data: data });
const KB = (...rows) => ({ inline_keyboard: rows.filter((r) => r.length) });
const CANCEL = B('✖ Cancel', 'x|c');
const MENU_ROWS = [['📶 Data', '📞 Airtime'], ['📺 Cable TV', '💡 Electricity'], ['🎓 Exam PIN', '💰 Balance'], ['🔄 Airtime to Cash', '🌍 Exchange'], ['🏦 Withdraw', '➕ Fund Wallet'], ['📜 History', '👤 Profile'], ['🎁 Referral', '💸 Send Money'], ['🆘 Support', '🚪 Logout']];
const MENU = Object.fromEntries(MENU_ROWS.flat().map((t) => [t, ({ Data: 'data', Airtime: 'airtime', 'Cable TV': 'cable', Electricity: 'electricity', 'Exam PIN': 'exam', Balance: 'balance', 'Airtime to Cash': 'a2c', Exchange: 'exchange', Withdraw: 'withdraw', 'Fund Wallet': 'fund', History: 'history', Profile: 'profile', Referral: 'referral', 'Send Money': 'send', Support: 'support', Logout: 'logout' })[t.replace(/^[^A-Za-z]+/, '')]]));
const REPLY_KB = { keyboard: MENU_ROWS.map((r) => r.map((text) => ({ text }))), resize_keyboard: true, is_persistent: true };
const SLASH = { '/menu': 'menu', '/start': 'menu', '/help': 'menu', '/balance': 'balance', '/data': 'data', '/airtime': 'airtime', '/cable': 'cable', '/electricity': 'electricity', '/exam': 'exam', '/a2c': 'a2c', '/exchange': 'exchange', '/withdraw': 'withdraw', '/fund': 'fund', '/history': 'history', '/profile': 'profile', '/referral': 'referral', '/send': 'send', '/support': 'support', '/logout': 'logout', '/cancel': 'menu' };

/* ------------------------------------------------------------------ Telegram + state helpers */
export async function tgSecret(env) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(env.AUTH_SECRET)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('telegram-webhook')));
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 48);
}
async function tg(env, method, payload) {
  try {
    const r = await fetch(TG + env.TELEGRAM_BOT_TOKEN + '/' + method, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload || {}) });
    return await r.json();
  } catch (e) { console.error('telegram call failed', method); return { ok: false, description: 'network' }; }
}
let botName = '';
async function botUser(env) { if (!botName) { const r = await tg(env, 'getMe'); botName = r.ok ? r.result.username : ''; } return botName; }
const loadSt = async (env, chat) => { const r = await env.DB.prepare('SELECT data, expires_at FROM tg_state WHERE chat_id=?').bind(chat).first(); if (!r || r.expires_at < now()) return {}; try { return JSON.parse(r.data) || {}; } catch { return {}; } };
const saveSt = (env, chat, st) => env.DB.prepare('INSERT OR REPLACE INTO tg_state(chat_id,data,expires_at) VALUES(?,?,?)').bind(chat, JSON.stringify(st), now() + STATE_TTL).run();

function mkCtx(env, h, chat, st) {
  const c = { env, h, chat, st, userId: null, mid: null };
  c.send = (text, markup) => tg(env, 'sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: markup });
  c.edit = async (text, markup) => {   // change the message the button was on; fall back to a new message
    if (!c.mid) return c.send(text, markup);
    const r = await tg(env, 'editMessageText', { chat_id: chat, message_id: c.mid, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: markup || { inline_keyboard: [] } });
    if (!r.ok && !/not modified/i.test(r.description || '')) return c.send(text, markup);
    return r;
  };
  c.del = (id) => (id ? tg(env, 'deleteMessage', { chat_id: chat, message_id: id }) : null);
  c.api = (path, body, method = 'POST') => h.api(c.userId, method, path, body);
  c.fn = (name, body) => c.api('/api/functions/' + name, body || {});
  c.set = async (patch) => { c.st = { ...c.st, ...patch }; await saveSt(env, chat, c.st); };
  c.reset = async (keep) => { c.st = keep || {}; await saveSt(env, chat, c.st); };
  return c;
}
const errOf = (r) => (r && r.j && r.j.error) || 'Something went wrong. Please try again.';
const fail = (c, r, back) => c.send('❌ ' + esc(errOf(r)), back || undefined);
const staleMsg = (c) => c.send('This menu has expired. Please start again from the menu below.', REPLY_KB);

/* ------------------------------------------------------------------ entry point (Telegram -> webhook) */
export async function handleTelegram(req, env, h) {
  const OK = new Response('ok');
  if (!env.TELEGRAM_BOT_TOKEN) return OK;
  if (req.headers.get('x-telegram-bot-api-secret-token') !== await tgSecret(env)) return new Response('forbidden', { status: 403 });
  let up; try { up = await req.json(); } catch { return OK; }
  // Telegram re-sends an update when we answer slowly. An update is processed only once, so no purchase can ever run twice.
  const seen = await env.DB.prepare('INSERT OR IGNORE INTO tg_seen(update_id,at) VALUES(?,?)').bind(Number(up.update_id), now()).run();
  if (seen.meta.changes !== 1) return OK;
  if (Math.random() < 0.02) await env.DB.prepare('DELETE FROM tg_seen WHERE at < ?').bind(now() - 86400).run();
  const cb = up.callback_query, msg = cb ? cb.message : up.message;
  if (!msg || !msg.chat || msg.chat.type !== 'private') return OK;
  const chat = String(msg.chat.id);
  let c;
  try {
    c = mkCtx(env, h, chat, await loadSt(env, chat));
    if (cb) { c.mid = msg.message_id; await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id }); }
    const ev = cb ? { data: String(cb.data || '') } : { text: typeof msg.text === 'string' ? msg.text.slice(0, 600) : '', mid: msg.message_id, from: msg.from };
    if (!cb && !ev.text) return OK;
    const lk = await env.DB.prepare('SELECT user_id, last_used FROM tg_links WHERE chat_id=?').bind(chat).first();
    if (lk && now() - Number(lk.last_used || 0) > IDLE_DAYS * 86400) { await env.DB.prepare('DELETE FROM tg_links WHERE chat_id=?').bind(chat).run(); await c.send('For your safety you were logged out after a long time of not using the bot. Please log in again.'); }
    else if (lk) { c.userId = lk.user_id; await env.DB.prepare('UPDATE tg_links SET last_used=? WHERE chat_id=?').bind(now(), chat).run(); }
    if (c.userId) await member(c, ev); else await guest(c, ev);
  } catch (e) {
    console.error('telegram handler error', e && e.message);
    try { (c || mkCtx(env, h, chat, {})).send('Something went wrong. Please try again.', REPLY_KB); } catch { /* ignore */ }
  }
  return OK;
}

// A personal notification of the app (deposit received, purchase finished...) is also sent to the customer's Telegram.
export async function tgPush(env, userId, title, message) {
  try {
    if (!env.TELEGRAM_BOT_TOKEN) return;
    const rows = (await env.DB.prepare('SELECT chat_id FROM tg_links WHERE user_id=?').bind(userId).all()).results;
    for (const r of rows) await tg(env, 'sendMessage', { chat_id: r.chat_id, text: `🔔 <b>${esc(title)}</b>\n${esc(message)}`, parse_mode: 'HTML' });
  } catch (e) { console.error('tg push failed'); }
}

// Admin: connect / check the bot (called from Admin -> Providers).
export async function tgAdmin(env, act, origin) {
  if (!env.TELEGRAM_BOT_TOKEN) return { error: 'Save the Telegram bot token first (Settings → Keys).' };
  const me = await tg(env, 'getMe');
  if (!me.ok) return { error: 'Telegram did not accept this token. Check it and save again.' };
  if (act === 'setup') {
    const w = await tg(env, 'setWebhook', { url: origin + '/api/webhook/telegram', secret_token: await tgSecret(env), allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
    if (!w.ok) return { error: 'Could not connect the bot: ' + (w.description || 'unknown error') };
    await tg(env, 'setMyCommands', { commands: [{ command: 'menu', description: 'Open the main menu' }, { command: 'balance', description: 'My wallets' }, { command: 'history', description: 'My transactions' }, { command: 'cancel', description: 'Cancel what I am doing' }] });
  }
  const wi = await tg(env, 'getWebhookInfo');
  const linked = (await env.DB.prepare('SELECT COUNT(*) n FROM tg_links').first()).n;
  let channel = '', channel_ok = null;
  if (String(env.TELEGRAM_CHANNEL || '').trim()) {
    channel = String(env.TELEGRAM_CHANNEL).trim();
    const m = await tg(env, 'getChatMember', { chat_id: channel, user_id: me.result.id });
    channel_ok = !!(m.ok && m.result && ['administrator', 'creator'].includes(m.result.status));
  }
  return { ok: true, channel, channel_ok, bot: '@' + me.result.username, webhook: !!(wi.result && wi.result.url), pending: wi.result ? wi.result.pending_update_count : 0, last_error: wi.result && wi.result.last_error_message ? String(wi.result.last_error_message).slice(0, 120) : '', linked };
}

/* ------------------------------------------------------------------ channel gate (optional): customers must be members of your Telegram channel */
const joinCache = new Map();
const channelLink = (env) => { const l = String(env.TELEGRAM_CHANNEL_LINK || '').trim(), ch = String(env.TELEGRAM_CHANNEL || '').trim(); return l || (ch.startsWith('@') ? 'https://t.me/' + ch.slice(1) : ''); };
async function channelOk(c) {
  const ch = String(c.env.TELEGRAM_CHANNEL || '').trim();
  if (!ch) return true;                                          // no channel set: nobody is blocked
  const hit = joinCache.get(c.chat); if (hit && Date.now() - hit < 300000) return true;   // checked in the last 5 minutes
  const r = await tg(c.env, 'getChatMember', { chat_id: ch, user_id: Number(c.chat) });
  const st = r.ok && r.result ? r.result.status : '';
  const ok = ['member', 'administrator', 'creator'].includes(st) || (st === 'restricted' && r.result.is_member);
  if (ok) { joinCache.set(c.chat, Date.now()); if (joinCache.size > 5000) joinCache.clear(); return true; }
  c.cantCheck = !r.ok;                                           // the bot itself is not allowed to look (not an admin of the channel)
  return false;
}
async function joinPrompt(c, again) {
  const link = channelLink(c.env);
  const t = c.cantCheck ? '⚠️ We could not check your channel membership right now. Please try again in a moment.' : (again ? '❌ You have not joined yet. Join the channel, then tap the button below.' : '📢 <b>One more step</b>\nPlease join our channel to use the bot. After joining, tap <b>I have joined</b>.');
  return c.send(t, KB(link ? [{ text: '📢 Join channel', url: link }] : [], [B('✅ I have joined', 'j|chk')]));
}

/* ------------------------------------------------------------------ not logged in */
const welcome = (c) => c.send('👋 <b>Welcome to UMARSHOYI-SUB</b>\nBuy data, airtime, cable TV, electricity and exam PINs, convert airtime to cash and more, all inside Telegram.\n\nLog in to your account, or create a new one.', KB([B('🔑 Login', 'a|login'), B('📝 Create account', 'a|reg')]));
async function linkChat(c, userId, from) {
  await c.env.DB.prepare('INSERT OR REPLACE INTO tg_links(chat_id,user_id,tg_user,last_used) VALUES(?,?,?,?)').bind(c.chat, userId, String((from && from.username) || ''), now()).run();
  c.userId = userId;
}
async function guest(c, ev) {
  const t = (ev.text || '').trim(), st = c.st || {};
  if (t.startsWith('/start') || (ev.text && (SLASH[t.split(/[ @]/)[0].toLowerCase()] || MENU[t]))) {
    const m = /^\/start\s+(?:ref_)?(USS\d{4,6})$/i.exec(t);
    await c.reset({ ref: m ? m[1].toUpperCase() : st.ref || '' });
    return welcome(c);
  }
  if (ev.data) {
    if (ev.data === 'a|login') { await c.set({ step: 'l_id' }); return c.edit('🔑 <b>Login</b>\nSend your <b>email or username</b>.', KB([CANCEL])); }
    if (ev.data === 'a|reg') { await c.set({ step: 'r_name', reg: {} }); return c.edit('📝 <b>Create account</b>\nWhat is your <b>full name</b>?', KB([CANCEL])); }
    if (ev.data === 'a|skipref') return regFinish(c, ev, '');
    if (ev.data === 'x|c') { await c.reset({ ref: st.ref || '' }); return welcome(c); }
    return welcome(c);
  }
  switch (st.step) {
    case 'l_id': await c.set({ step: 'l_pw', lid: t.slice(0, 80) }); return c.send('Now send your <b>password</b>. I will delete your message right away.', KB([CANCEL]));
    case 'l_pw': {
      await c.del(ev.mid);
      const r = await c.h.anon('/api/auth/login', { email: st.lid, password: t }, c.chat);
      await c.reset({ ref: st.ref || '' });
      if (!r.j.user) return c.send('❌ ' + esc(r.j.error || 'Login failed.') + '\nTap Login to try again.', KB([B('🔑 Login', 'a|login'), B('📝 Create account', 'a|reg')]));
      await linkChat(c, r.j.user.id, ev.from);
      if (!(await channelOk(c))) return joinPrompt(c);
      return home(c, '✅ Logged in. Welcome back!');
    }
    case 'r_name': if (t.length < 2) return c.send('Please send your full name.'); await c.set({ step: 'r_phone', reg: { ...st.reg, full_name: t.slice(0, 60) } }); return c.send('Your <b>phone number</b> (e.g. 08012345678)?');
    case 'r_phone': { const p = normPhone(t); if (!p) return c.send('Enter a valid phone number, e.g. 08012345678.'); await c.set({ step: 'r_user', reg: { ...st.reg, phone: p } }); return c.send('Choose a <b>username</b> (3 to 20 letters, numbers or underscore).'); }
    case 'r_user': { const u = t.toLowerCase().replace(/^@/, ''); if (!/^[a-z0-9_]{3,20}$/.test(u)) return c.send('Username must be 3 to 20 letters, numbers or underscore.'); await c.set({ step: 'r_email', reg: { ...st.reg, username: u } }); return c.send('Your <b>email address</b>?'); }
    case 'r_email': { const e = t.toLowerCase(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return c.send('Enter a valid email address.'); await c.set({ step: 'r_pw', reg: { ...st.reg, email: e } }); return c.send('Choose a <b>password</b> (at least 8 characters). I will delete your message right away.'); }
    case 'r_pw': await c.del(ev.mid); if (t.length < 8) return c.send('Password must be at least 8 characters. Send it again.'); await c.set({ step: 'r_pin', reg: { ...st.reg, password: t } }); return c.send('Now choose a <b>4-digit transaction PIN</b>. You will need it for every purchase. I will delete your message right away.');
    case 'r_pin': await c.del(ev.mid); if (!/^\d{4}$/.test(t)) return c.send('The PIN must be exactly 4 digits. Send it again.'); await c.set({ step: 'r_ref', reg: { ...st.reg, pin: t } }); if (st.ref) return regFinish(c, ev, st.ref); return c.send('Do you have a <b>referral code</b>? Send it, or tap Skip.', KB([B('Skip', 'a|skipref')]));
    case 'r_ref': return regFinish(c, ev, /^USS\d{4,6}$/i.test(t) ? t.toUpperCase() : '');
    default: return welcome(c);
  }
}
async function regFinish(c, ev, ref) {
  const g = c.st.reg || {};
  if (!g.pin || !g.password) { await c.reset({}); return welcome(c); }
  const r = await c.h.anon('/api/auth/signup', { email: g.email, password: g.password, options: { data: { full_name: g.full_name, phone: g.phone, username: g.username, raw_pin: g.pin, referral_code_used: ref } } }, c.chat);
  await c.reset({});
  if (!r.j.user) return c.send('❌ ' + esc(r.j.error || 'Could not create the account.') + '\nTap below to try again.', KB([B('📝 Create account', 'a|reg'), B('🔑 Login', 'a|login')]));
  await linkChat(c, r.j.user.id, ev.from);
  if (!(await channelOk(c))) return joinPrompt(c);
  return home(c, '🎉 Your account is ready! Fund your wallet and start buying.');
}

/* ------------------------------------------------------------------ logged in */
const home = (c, text) => c.send(text || 'What would you like to do?', REPLY_KB);
async function member(c, ev) {
  const joined = await channelOk(c), chk = ev.data === 'j|chk';
  if (!joined) return joinPrompt(c, chk);
  if (chk) { await c.edit('\u2705 Thank you!'); return home(c, 'You can now use the bot. What would you like to do?'); }
  if (ev.text !== undefined) {
    const t = ev.text.trim(), word = t.split(/[ @]/)[0].toLowerCase();
    const cmd = MENU[t] || SLASH[word];
    if (cmd) { await c.reset(); return runCmd(c, cmd); }
    if (c.st.step) return stepText(c, t, ev);
    return home(c, 'Choose from the menu below.');
  }
  return onButton(c, ev.data);
}
async function runCmd(c, cmd) {
  switch (cmd) {
    case 'menu': return home(c);
    case 'balance': return balance(c);
    case 'data': return c.send('📶 <b>Buy Data</b>\nChoose the network:', netKb('d|n'));
    case 'airtime': return c.send('📞 <b>Buy Airtime</b>\nChoose the network:', netKb('a2|n'));
    case 'cable': return cableStart(c);
    case 'electricity': return elecStart(c);
    case 'exam': return examStart(c);
    case 'a2c': return a2cStart(c);
    case 'exchange': return exStart(c);
    case 'withdraw': return wdStart(c);
    case 'fund': return fund(c);
    case 'history': return history(c, 0);
    case 'profile': return profile(c);
    case 'referral': return referral(c);
    case 'send': return sendStart(c);
    case 'support': return support(c);
    case 'logout': return c.send('Do you want to log out of this chat?', KB([B('Yes, log out', 'lo|y'), CANCEL]));
    default: return home(c);
  }
}
const netKb = (p) => KB(NETS.slice(0, 2).map((n) => B(NETLABEL[n], `${p}|${n}`)), NETS.slice(2).map((n) => B(NETLABEL[n], `${p}|${n}`)), [CANCEL]);

async function balance(c) {
  const r = await c.fn('wallet-summary'); if (r.j.error) return fail(c, r);
  const w = r.j;
  return c.send(`💰 <b>Your wallets</b>\n\n📱 VTU / Main Wallet: <b>${N(w.main)}</b>\n🌍 Exchange Wallet: <b>${N(w.exchange)}</b>\n🔄 Airtime-to-Cash Wallet: <b>${N(w.atc)}</b>\n\nTotal: <b>${N(w.total)}</b>`, KB([B('➕ Fund Wallet', 'm|fund'), B('🏦 Withdraw', 'm|withdraw')]));
}

/* ---- the one place where a purchase is confirmed with the transaction PIN ---- */
async function askPin(c, act, summary) {
  await c.set({ step: 'pin', act });
  const t = `${summary}\n\n🔐 Send your <b>4-digit transaction PIN</b> to confirm. I will delete your message right away.`;
  return c.mid ? c.edit(t, KB([CANCEL])) : c.send(t, KB([CANCEL]));
}
function pinsText(ref) {
  try { const v = JSON.parse(ref); const arr = Array.isArray(v) ? v : [v]; return arr.map((p) => (typeof p === 'string' ? p : Object.entries(p).map(([k, x]) => `${k}: ${x}`).join(' · '))).map((s) => '<code>' + esc(s) + '</code>').join('\n'); }
  catch { return ref ? '<code>' + esc(ref) + '</code>' : ''; }
}
async function runAct(c, act, pin) {
  const r = await c.fn(act.fn, { ...act.body, pin });
  const j = r.j || {};
  if (j.error) {
    if (/PIN/i.test(j.error) && !/not set|too many/i.test(j.error)) return c.send('❌ ' + esc(j.error) + '\nSend your PIN again, or cancel.', KB([CANCEL]));
    await c.reset(); return c.send('❌ ' + esc(j.error), REPLY_KB);
  }
  await c.reset();
  const d = j.data || j;
  const gwl = d.giveaway ? `\n🎁 <b>${esc(d.giveaway.name)}</b>: you saved ${N(d.giveaway.discount)}` : '';
  if (d.pending) return c.send('⏳ ' + esc(d.message || 'Your request is being processed. We will notify you when it is done.') + gwl, REPLY_KB);
  if (act.fn === 'exchange-create' && d.link) return c.send(`🌍 Your payment link is ready. You will receive about <b>${N(d.receive_ngn)}</b> in your Exchange Wallet after payment.`, KB([{ text: '💳 Pay now', url: d.link }]));
  let t = '✅ <b>Successful</b>';
  if (act.fn === 'a2c-convert') t += `\n${N(d.credited)} was added to your Airtime-to-Cash Wallet.`;
  else if (d.message) t += '\n' + esc(d.message);
  if (d.token) t += `\n🔑 Token: <code>${esc(d.token)}</code>${d.units ? '\nUnits: ' + esc(d.units) : ''}`;
  if (act.fn === 'buy-exam-pin' && d.id) { const x = await c.fn('tx-detail', { id: d.id }); const ref = x.j && x.j.transaction && x.j.transaction.reference; if (ref) t += '\n\n🎓 Your PIN(s):\n' + pinsText(ref); }
  if (act.note) t += '\n' + esc(act.note);
  t += gwl;
  return c.send(t, REPLY_KB);
}

/* ------------------------------------------------------------------ text typed during a step */
async function stepText(c, t, ev) {
  const st = c.st;
  switch (st.step) {
    case 'pin': {
      await c.del(ev.mid);
      if (!/^\d{4}$/.test(t)) return c.send('The PIN is 4 digits. Send it again, or cancel.', KB([CANCEL]));
      return runAct(c, st.act, t);
    }
    case 'd_phone': case 'a2_phone': return phoneIn(c, t, st.flow);
    case 'a2_amt': {
      const amt = Math.floor(Number(t.replace(/[,₦\s]/g, '')));
      const cat = (await c.fn('get-catalog')).j.airtime || { min: 50, max: 100000 };
      if (!(amt >= cat.min && amt <= cat.max)) return c.send(`Enter an amount between ${N(cat.min)} and ${N(cat.max)}.`);
      await c.set({ step: 'a2_phone', amt, fee: Math.ceil(amt * (cat.fee_percent || 0) / 100 + (cat.fee_fixed || 0)) });
      return c.send(`Send the <b>phone number</b> to receive ${N(amt)} ${NETLABEL[st.net]} airtime.`, KB([B('📱 My number', 'p|me'), CANCEL]));
    }
    case 'c_card': {
      const card = t.replace(/\s/g, ''); if (!/^\d{8,15}$/.test(card)) return c.send('Enter a valid smartcard / IUC number (8 to 15 digits).');
      const v = await c.fn('verify-smartcard', { provider: st.prov, smartcard: card }); if (v.j.error) return fail(c, v, KB([CANCEL]));
      const pl = st.plans[st.pi], owner = v.j.name ? `\nCard owner: <b>${esc(v.j.name)}</b>${v.j.status ? ' (' + esc(v.j.status) + ')' : ''}` : '\n⚠️ Please check the number carefully: the owner name cannot be shown.';
      await c.set({ step: 'confirm', act: { fn: 'buy-cable', body: { provider: st.prov, planCode: pl[0], smartcard: card } }, sum: `📺 <b>${esc(pl[1])}</b>\nSmartcard: <code>${card}</code>${owner}\nPrice: <b>${N(pl[2])}</b>` });
      return c.send(c.st.sum, KB([B('✅ Confirm', 'buy|go'), CANCEL]));
    }
    case 'e_meter': {
      const m = t.replace(/\s/g, ''); if (!/^\d{6,15}$/.test(m)) return c.send('Enter a valid meter number.');
      const v = await c.fn('verify-meter', { discoCode: st.disco, meterType: st.mtype, meterNumber: m }); if (v.j.error) return fail(c, v, KB([CANCEL]));
      await c.set({ step: 'e_amt', meter: m, owner: v.j.name || '' });
      return c.send(`Meter owner: <b>${esc(v.j.name || 'not shown')}</b>${v.j.address ? '\n' + esc(v.j.address) : ''}\n\nSend the <b>amount</b> to buy (${N(st.min)} to ${N(st.max)}).`, KB([CANCEL]));
    }
    case 'e_amt': {
      const amt = Math.floor(Number(t.replace(/[,₦\s]/g, ''))); if (!(amt >= st.min && amt <= st.max)) return c.send(`Enter an amount between ${N(st.min)} and ${N(st.max)}.`);
      const fee = Math.ceil(amt * (st.fp || 0) / 100 + (st.ff || 0));
      await c.set({ step: 'confirm', act: { fn: 'buy-electricity', body: { discoCode: st.disco, meterType: st.mtype, meterNumber: st.meter, unitsAmount: amt } }, sum: `💡 <b>${esc(st.dname)}</b> (${st.mtype})\nMeter: <code>${st.meter}</code>\nOwner: ${esc(st.owner || '-')}\nAmount: ${N(amt)}${fee ? '\nService fee: ' + N(fee) : ''}\nTotal: <b>${N(amt + fee)}</b>` });
      return c.send(c.st.sum, KB([B('✅ Confirm', 'buy|go'), CANCEL]));
    }
    case 'x_qty': {
      const q = Math.floor(Number(t)); if (!(q >= 1 && q <= 10)) return c.send('Send a number from 1 to 10.');
      return examConfirm(c, q);
    }
    case 't_phone': {   // airtime-to-cash: the line to convert
      const p = normPhone(t); if (!p) return c.send('Enter the phone number of the line, e.g. 08012345678.');
      const r = await c.fn('a2c-send-otp', { network: st.net, phone: p }); if (r.j.error) return fail(c, r, KB([CANCEL]));
      await c.set({ step: 't_otp', phone: p });
      return c.send(`A code was sent to <b>${p}</b> by the network. Send the code.`, KB([CANCEL]));
    }
    case 't_otp': {
      await c.del(ev.mid);
      const r = await c.fn('a2c-verify-otp', { network: st.net, phone: st.phone, otp: t.replace(/\s/g, '') }); if (r.j.error) return fail(c, r, KB([CANCEL]));
      const d = r.j.data || {};
      await c.set({ step: 't_amt', a2c: d.token, min: d.min, max: d.max, pct: d.pct, bal: d.balance });
      return c.send(`✅ Line confirmed.${d.balance != null ? '\nAirtime on the line: <b>' + N(d.balance) + '</b>' : ''}\nYou receive <b>${d.pct}%</b> of the airtime you convert.\n\nSend the <b>amount</b> of airtime to convert (${N(d.min)} to ${N(d.max)}).`, KB([CANCEL]));
    }
    case 't_amt': {
      const amt = Math.floor(Number(t.replace(/[,₦\s]/g, ''))); if (!(amt >= st.min && amt <= st.max)) return c.send(`Enter an amount between ${N(st.min)} and ${N(st.max)}.`);
      if (st.bal != null && amt > st.bal) return c.send(`The line only has ${N(st.bal)} airtime.`);
      await c.set({ step: 't_spin', amt });
      return c.send('Send the <b>Share &amp; Sell PIN</b> of this line (4 to 6 digits). I will delete your message right away.', KB([CANCEL]));
    }
    case 't_spin': {
      await c.del(ev.mid); if (!/^\d{4,6}$/.test(t)) return c.send('The Share &amp; Sell PIN is 4 to 6 digits. Send it again.');
      await c.set({ step: 'confirm', act: { fn: 'a2c-convert', body: { token: st.a2c, amount: st.amt, sharePin: t } }, sum: `🔄 <b>Airtime to Cash</b>\nLine: <code>${st.phone}</code> (${NETLABEL[st.net]})\nAirtime: ${N(st.amt)}\nYou receive about: <b>${N(Math.floor(st.amt * st.pct / 100))}</b>` });
      return c.send(c.st.sum, KB([B('✅ Confirm', 'buy|go'), CANCEL]));
    }
    case 'g_amt': {
      const amt = Number(t.replace(/[,\s]/g, '')); if (!(amt > 0)) return c.send('Enter a valid amount.');
      const r = await c.fn('exchange-quote', { currency: st.cur, amount: amt }); if (r.j.error) return fail(c, r, KB([CANCEL]));
      const q = r.j.quote;
      await c.set({ step: 'confirm', act: { fn: 'exchange-create', body: { currency: st.cur, amount: amt } }, sum: `🌍 <b>Exchange</b>\nYou pay: <b>${amt} ${st.cur}</b>\nYou receive: <b>${N(q.receive_ngn)}</b> in your Exchange Wallet` });
      return c.send(c.st.sum, KB([B('✅ Confirm', 'buy|go'), CANCEL]));
    }
    case 'w_amt': {
      const amt = Math.floor(Number(t.replace(/[,₦\s]/g, ''))); if (!(amt > 0)) return c.send('Enter a valid amount.');
      const r = await c.fn('withdraw-quote', { wallet: st.wal, amount: amt, dest: st.dest }); if (r.j.error) return fail(c, r, KB([CANCEL]));
      const q = r.j.quote;
      if (st.dest === 'main') { await c.set({ step: 'confirm', act: { fn: 'withdraw-create', body: { wallet: st.wal, amount: amt, dest: 'main' } }, sum: `🔁 Move <b>${N(amt)}</b> from your ${st.wal === 'atc' ? 'Airtime-to-Cash' : 'Exchange'} Wallet to your Main Wallet (free).` }); return c.send(c.st.sum, KB([B('✅ Confirm', 'buy|go'), CANCEL])); }
      const banks = (await c.fn('bank-accounts')).j.items || [];
      await c.set({ step: 'w_bank', amt, q, banks: banks.map((b) => [b.id, b.bank_name, b.account_number, b.account_name]) });
      return c.send(`Amount: ${N(q.amount)}\nFee: ${N(q.fee)}\nYou receive: <b>${N(q.net)}</b>\n\nChoose the bank account:`, KB(...banks.map((b, i) => [B(`${b.bank_name} ${b.account_number}`, 'w|b|' + i)]), [B('➕ Add bank account', 'bk|add')], [CANCEL]));
    }
    case 'b_search': {
      const banks = ((await c.fn('get-banks')).j.banks || []).filter((b) => b.name.toLowerCase().includes(t.toLowerCase())).slice(0, 8);
      if (!banks.length) return c.send('No bank found with that name. Send the bank name again.');
      await c.set({ step: 'b_pick', list: banks.map((b) => [b.code, b.name]) });
      return c.send('Choose the bank:', KB(...banks.map((b, i) => [B(b.name, 'bk|k|' + i)]), [CANCEL]));
    }
    case 'b_acct': {
      const a = t.replace(/\s/g, ''); if (!/^\d{10}$/.test(a)) return c.send('Send the 10-digit account number.');
      const r = await c.fn('bank-resolve', { bankCode: st.bcode, accountNumber: a }); if (r.j.error) return fail(c, r, KB([CANCEL]));
      await c.set({ step: 'b_save', acct: a, aname: r.j.account_name });
      return c.send(`Bank: <b>${esc(st.bname)}</b>\nAccount: <code>${a}</code>\nName: <b>${esc(r.j.account_name)}</b>\n\nSave this account?`, KB([B('✅ Save', 'bk|save'), CANCEL]));
    }
    case 's_to': {
      const r = await c.fn('transfer-lookup', { to: t }); if (r.j.error) return fail(c, r, KB([CANCEL]));
      await c.set({ step: 's_wal', to: r.j.user.id, toname: r.j.user.name, lim: r.j.limits });
      const w = (await c.fn('wallet-summary')).j;
      return c.send(`Send to: <b>${esc(r.j.user.name)}</b> (${esc(r.j.user.username)})\nThe money goes to their Main Wallet.\n\nTake the money from:`, KB([B(`Main ${N(w.main)}`, 's|w|main')], [B(`Exchange ${N(w.exchange)}`, 's|w|exchange'), B(`Airtime-to-Cash ${N(w.atc)}`, 's|w|atc')], [CANCEL]));
    }
    case 's_amt': {
      const amt = Math.floor(Number(t.replace(/[,₦\s]/g, ''))); const l = st.lim || { min: 100, max: 200000 };
      if (!(amt >= l.min && amt <= l.max)) return c.send(`Enter an amount between ${N(l.min)} and ${N(l.max)}.`);
      await c.set({ step: 'confirm', act: { fn: 'transfer-user', body: { wallet: st.swal, amount: amt, to_id: st.to } }, sum: `💸 Send <b>${N(amt)}</b> to <b>${esc(st.toname)}</b>` });
      return c.send(c.st.sum, KB([B('✅ Confirm', 'buy|go'), CANCEL]));
    }
    case 'cp_old': await c.del(ev.mid); if (!/^\d{4}$/.test(t)) return c.send('The PIN is 4 digits.'); await c.set({ step: 'cp_new', oldpin: t }); return c.send('Now send your <b>new 4-digit PIN</b>.');
    case 'cp_new': {
      await c.del(ev.mid); if (!/^\d{4}$/.test(t)) return c.send('The PIN must be exactly 4 digits.');
      const r = await c.api('/api/rpc/update_transaction_pin', { p_old_pin: st.oldpin, p_new_pin: t }); await c.reset();
      return r.j.error ? c.send('❌ ' + esc(r.j.error), REPLY_KB) : c.send('✅ Your transaction PIN was changed.', REPLY_KB);
    }
    case 'pw_pin': {
      await c.del(ev.mid); const r = await c.api('/api/rpc/verify_transaction_pin', { p_pin: t });
      if (!r.j.data) return c.send('❌ Wrong PIN. Send your transaction PIN again, or cancel.', KB([CANCEL]));
      await c.set({ step: 'pw_new' }); return c.send('Send your <b>new password</b> (at least 8 characters). I will delete your message right away.');
    }
    case 'pw_new': {
      await c.del(ev.mid); if (t.length < 8) return c.send('The password must be at least 8 characters. Send it again.');
      const r = await c.api('/api/auth/password', { password: t }, 'PATCH'); await c.reset();
      return r.j.error ? c.send('❌ ' + esc(r.j.error), REPLY_KB) : c.send('✅ Your password was changed.', REPLY_KB);
    }
    default: return home(c, 'Choose from the menu below.');
  }
}

/* ------------------------------------------------------------------ button presses */
async function onButton(c, data) {
  const [k, a, b] = data.split('|'), st = c.st || {};
  if (k === 'x' && a === 'c') { await c.reset(); await c.edit('Cancelled.'); return home(c); }
  if (k === 'lo') { await c.env.DB.prepare('DELETE FROM tg_links WHERE chat_id=?').bind(c.chat).run(); await c.reset(); c.userId = null; await c.edit('You are logged out.'); return c.send('Tap below to log in again.', { remove_keyboard: true }).then(() => welcome(c)); }
  if (k === 'm') return runCmd(c, a);
  if (k === 'buy' && a === 'go') { if (!st.act) return staleMsg(c); return askPin(c, st.act, st.sum || 'Please confirm.'); }
  if (k === 'p' && a === 'me') { const p = await c.api('/api/profile', null, 'GET'); const ph = normPhone(p.j.data && p.j.data.phone); if (!ph) return c.send('Your saved phone number is not valid. Please type the number.'); return phoneIn(c, ph, st.flow); }
  if (k === 'p' && a === 'go') return confirmNumber(c);
  if (k === 'p' && a === 'ch') { await c.set({ step: st.flow === 'data' ? 'd_phone' : 'a2_phone' }); return c.edit('Send the correct phone number.', KB([CANCEL])); }

  /* ---- data ---- */
  if (k === 'd' && a === 'n') {
    const r = await c.fn('get-sabildata-plans'); if (r.j.error) return fail(c, r);
    const plans = (r.j.plans || []).filter((p) => String(p.network).toLowerCase() === b);
    if (!plans.length) return c.edit(`No ${NETLABEL[b]} data plans are available right now. Try again later.`, KB([B('⬅ Back', 'm|data')]));
    const cats = [...new Set(plans.map((p) => p.plan))];
    await c.set({ flow: 'data', step: '', net: b, plans: plans.map((p) => [p.data_id, p.plan, p.size, p.validity, p.price]), cats });
    return c.edit(`📶 <b>${NETLABEL[b]} Data</b>\nChoose the plan type:`, KB(...cats.map((x, i) => [B(String(x), 'd|c|' + i)]), [B('⬅ Back', 'm|data'), CANCEL]));
  }
  if (k === 'd' && (a === 'c' || a === 'pg')) {
    if (!st.plans) return staleMsg(c);
    const ci = a === 'c' ? Number(b) : st.ci, page = a === 'pg' ? Number(b) : 0, cat = st.cats[ci];
    const list = st.plans.map((p, i) => ({ p, i })).filter((x) => x.p[1] === cat), per = 8, slice = list.slice(page * per, page * per + per);
    await c.set({ ci });
    const nav = []; if (page > 0) nav.push(B('⬅ Prev', 'd|pg|' + (page - 1))); if ((page + 1) * per < list.length) nav.push(B('Next ➡', 'd|pg|' + (page + 1)));
    return c.edit(`📶 <b>${NETLABEL[st.net]} ${esc(cat)}</b>\nChoose a plan:`, KB(...slice.map((x) => [B(`${x.p[2]} · ${x.p[3]} — ${N(x.p[4])}`, 'd|p|' + x.i)]), nav, [B('⬅ Back', 'd|n|' + st.net), CANCEL]));
  }
  if (k === 'd' && a === 'p') {
    const p = st.plans && st.plans[Number(b)]; if (!p) return staleMsg(c);
    await c.set({ step: 'd_phone', pi: Number(b), flow: 'data' });
    return c.edit(`📶 <b>${p[2]} ${NETLABEL[st.net]} ${esc(p[1])}</b> · ${esc(p[3])}\nPrice: <b>${N(p[4])}</b>\n\nSend the <b>phone number</b> to receive this data.`, KB([B('📱 My number', 'p|me'), CANCEL]));
  }

  /* ---- airtime ---- */
  if (k === 'a2' && a === 'n') {
    const cat = (await c.fn('get-catalog')).j.airtime || { min: 50, max: 100000 };
    await c.set({ flow: 'air', step: 'a2_amt', net: b });
    return c.edit(`📞 <b>${NETLABEL[b]} Airtime</b>\nSend the <b>amount</b> (${N(cat.min)} to ${N(cat.max)}).`, KB([CANCEL]));
  }

  /* ---- cable ---- */
  if (k === 'c' && a === 'p') {
    const r = await c.fn('get-cable-plans', { provider: b }); if (r.j.error) return fail(c, r);
    const plans = (r.j.plans || []); if (!plans.length) return c.edit('No packages are available for this provider right now.', KB([CANCEL]));
    await c.set({ flow: 'cable', prov: b, plans: plans.map((p) => [p.code, p.name, p.price]), cpage: 0 });
    return cablePage(c, 0);
  }
  if (k === 'c' && a === 'pg') return cablePage(c, Number(b));
  if (k === 'c' && a === 's') { if (!st.plans || !st.plans[Number(b)]) return staleMsg(c); await c.set({ step: 'c_card', pi: Number(b) }); return c.edit(`Send the <b>smartcard / IUC number</b> for ${esc(st.plans[Number(b)][1])}.`, KB([CANCEL])); }

  /* ---- electricity ---- */
  if (k === 'e' && a === 'd') { const d = st.discos && st.discos[Number(b)]; if (!d) return staleMsg(c); await c.set({ disco: d[0], dname: d[1] }); return c.edit(`💡 <b>${esc(d[1])}</b>\nPrepaid or postpaid?`, KB([B('Prepaid', 'e|t|prepaid'), B('Postpaid', 'e|t|postpaid')], [CANCEL])); }
  if (k === 'e' && a === 't') { await c.set({ step: 'e_meter', mtype: b }); return c.edit(`Send the <b>${b} meter number</b>.`, KB([CANCEL])); }

  /* ---- exam ---- */
  if (k === 'x' && a === 'e') { await c.set({ exam: b, step: 'x_qty' }); return c.edit('How many PINs? Tap a number or send one (1 to 10).', KB([1, 2, 3, 5].map((q) => B(String(q), 'x|q|' + q)), [CANCEL])); }
  if (k === 'x' && a === 'q') return examConfirm(c, Number(b));

  /* ---- airtime to cash ---- */
  if (k === 't' && a === 'n') { await c.set({ step: 't_phone', net: b }); return c.edit(`🔄 <b>${NETLABEL[b]} Airtime to Cash</b>\nSend the <b>phone number of the line</b> that has the airtime.`, KB([CANCEL])); }

  /* ---- exchange ---- */
  if (k === 'g' && a === 'c') { await c.set({ step: 'g_amt', cur: b }); return c.edit(`Send the amount in <b>${b}</b> that you want to pay.`, KB([CANCEL])); }

  /* ---- withdraw ---- */
  if (k === 'w' && a === 'w') { await c.set({ wal: b, step: '' }); return c.edit('Where should the money go?', KB([B('🏦 My bank account', 'w|d|bank')], [B('📱 My Main Wallet (free)', 'w|d|main')], [CANCEL])); }
  if (k === 'w' && a === 'd') { await c.set({ dest: b, step: 'w_amt' }); return c.edit('Send the <b>amount</b>.', KB([CANCEL])); }
  if (k === 'w' && a === 'b') {
    const bk = st.banks && st.banks[Number(b)]; if (!bk) return staleMsg(c);
    await c.set({ step: 'confirm', act: { fn: 'withdraw-create', body: { wallet: st.wal, amount: st.amt, dest: 'bank', bankAccountId: bk[0] } }, sum: `🏦 <b>Withdraw</b>\nAmount: ${N(st.q.amount)}\nFee: ${N(st.q.fee)}\nYou receive: <b>${N(st.q.net)}</b>\nTo: ${esc(bk[1])} ${esc(bk[2])}\n${esc(bk[3])}` });
    return c.edit(c.st.sum, KB([B('✅ Confirm', 'buy|go'), CANCEL]));
  }

  /* ---- bank accounts ---- */
  if (k === 'bk') {
    if (a === 'list') return bankList(c);
    if (a === 'add') { await c.set({ step: 'b_search' }); return c.edit('Send the <b>name of the bank</b> (for example: GTB, Opay, Access).', KB([CANCEL])); }
    if (a === 'k') { const x = st.list && st.list[Number(b)]; if (!x) return staleMsg(c); await c.set({ step: 'b_acct', bcode: x[0], bname: x[1] }); return c.edit(`${esc(x[1])}\nSend the <b>10-digit account number</b>.`, KB([CANCEL])); }
    if (a === 'save') { const r = await c.fn('bank-account-add', { bankCode: st.bcode, accountNumber: st.acct }); if (r.j.error) return fail(c, r); await c.reset(); await c.edit('✅ Bank account saved.'); return bankList(c); }
    if (a === 'del') { const r = await c.fn('bank-account-delete', { id: b }); if (r.j.error) return fail(c, r); await c.edit('Bank account removed.'); return bankList(c); }
  }

  /* ---- history ---- */
  if (k === 'h' && a === 'o') return history(c, Number(b) || 0);
  if (k === 'h' && a === 'd') return txDetail(c, b);

  /* ---- send money ---- */
  if (k === 's' && a === 'w') { await c.set({ swal: b, step: 's_amt' }); return c.edit(`Send the <b>amount</b> (${N((st.lim || {}).min || 100)} to ${N((st.lim || {}).max || 200000)}).`, KB([CANCEL])); }

  /* ---- profile ---- */
  if (k === 'pf') {
    if (a === 'pin') { await c.set({ step: 'cp_old' }); return c.edit('Send your <b>current 4-digit PIN</b>. I will delete your message right away.', KB([CANCEL])); }
    if (a === 'pw') { await c.set({ step: 'pw_pin' }); return c.edit('To change your password, send your <b>transaction PIN</b> first. I will delete your message right away.', KB([CANCEL])); }
  }
  return staleMsg(c);
}

async function phoneIn(c, t, flow) {
  const p = normPhone(t); if (!p) return c.send('Enter a valid phone number, e.g. 08012345678.');
  await c.set({ phone: p });
  const det = detectNet(p);
  if (det && det !== c.st.net) return c.send(`⚠️ This number looks like a <b>${NETLABEL[det]}</b> number, but you chose <b>${NETLABEL[c.st.net]}</b>. Money sent to the wrong network is lost.`, KB([B('Continue anyway', 'p|go')], [B('Change number', 'p|ch')], [CANCEL]));
  return confirmNumber(c);
}
async function confirmNumber(c) {
  const st = c.st;
  if (st.flow === 'data') {
    const p = st.plans[st.pi];
    let gq = null; try { const q = (await c.fn('get-giveaway-quote', { network: st.net, planCode: p[0], phone: st.phone })).j; if (q && q.eligible) gq = q; } catch {}
    const body = { network: st.net, planCode: p[0], phone: st.phone }; if (gq) body.giveaway = gq.id;
    const price = gq ? `<s>${N(p[4])}</s> <b>${gq.pay > 0 ? N(gq.pay) : 'FREE'}</b>\n🎁 <b>${esc(gq.name)}</b>: you save ${N(gq.discount)} (${gq.left} left)` : `<b>${N(p[4])}</b>`;
    await c.set({ step: 'confirm', act: { fn: 'buy-data', body }, sum: `📶 <b>${p[2]} ${NETLABEL[st.net]} ${esc(p[1])}</b> · ${esc(p[3])}\nNumber: <code>${st.phone}</code>\nPrice: ${price}` });
  } else {
    await c.set({ step: 'confirm', act: { fn: 'buy-airtime', body: { network: st.net, phone: st.phone, amount: st.amt } }, sum: `📞 <b>${N(st.amt)} ${NETLABEL[st.net]} airtime</b>\nNumber: <code>${st.phone}</code>${st.fee ? '\nService fee: ' + N(st.fee) : ''}\nTotal: <b>${N(st.amt + st.fee)}</b>` });
  }
  return c.send(c.st.sum, KB([B('✅ Confirm', 'buy|go'), CANCEL]));
}

/* ---- cable ---- */
async function cableStart(c) {
  const cat = (await c.fn('get-catalog')).j.cable_available || {};
  const list = ['dstv', 'gotv', 'startimes'].filter((p) => cat[p]);
  if (!list.length) return c.send('Cable TV is not available right now.', REPLY_KB);
  return c.send('📺 <b>Cable TV</b>\nChoose the provider:', KB(list.map((p) => B({ dstv: 'DStv', gotv: 'GOtv', startimes: 'Startimes' }[p], 'c|p|' + p)), [CANCEL]));
}
function cablePage(c, page) {
  const st = c.st, per = 8, list = st.plans, slice = list.slice(page * per, page * per + per);
  const nav = []; if (page > 0) nav.push(B('⬅ Prev', 'c|pg|' + (page - 1))); if ((page + 1) * per < list.length) nav.push(B('Next ➡', 'c|pg|' + (page + 1)));
  return c.edit(`📺 <b>${esc(st.prov.toUpperCase())}</b>\nChoose a package:`, KB(...slice.map((p, i) => [B(`${p[1]} — ${N(p[2])}`, 'c|s|' + (page * per + i))]), nav, [CANCEL]));
}

/* ---- electricity ---- */
async function elecStart(c) {
  const e = (await c.fn('get-catalog')).j.electricity; if (!e || !e.discos || !e.discos.length) return c.send('Electricity is not available right now.', REPLY_KB);
  await c.set({ flow: 'elec', discos: e.discos.map((d) => [d.code, d.name]), min: e.min, max: e.max, fp: e.fee_percent, ff: e.fee_fixed });
  return c.send('💡 <b>Electricity</b>\nChoose the distribution company:', KB(...e.discos.map((d, i) => [B(d.name, 'e|d|' + i)]), [CANCEL]));
}

/* ---- exam pins ---- */
async function examStart(c) {
  const ex = (await c.fn('get-catalog')).j.exam || {}, list = Object.entries(ex).filter(([, e]) => e.available);
  if (!list.length) return c.send('Exam PINs are not available right now.', REPLY_KB);
  await c.set({ flow: 'exam', exams: Object.fromEntries(list.map(([id, e]) => [id, [e.name, e.price]])) });
  return c.send('🎓 <b>Exam PIN</b>\nChoose the exam:', KB(...list.map(([id, e]) => [B(`${e.name} — ${N(e.price)}`, 'x|e|' + id)]), [CANCEL]));
}
async function examConfirm(c, q) {
  const st = c.st, e = st.exams && st.exams[st.exam]; if (!e) return staleMsg(c);
  await c.set({ step: 'confirm', act: { fn: 'buy-exam-pin', body: { examType: st.exam, quantity: q } }, sum: `🎓 <b>${esc(e[0])}</b> x${q}\nTotal: <b>${N(e[1] * q)}</b>` });
  return c.send(c.st.sum, KB([B('✅ Confirm', 'buy|go'), CANCEL]));
}

/* ---- airtime to cash ---- */
async function a2cStart(c) {
  const r = await c.fn('a2c-info'); if (r.j.error) return fail(c, r);
  if (!r.j.enabled) return c.send('Airtime to Cash is not available right now.', REPLY_KB);
  return c.send('🔄 <b>Airtime to Cash</b>\nChoose the network of the airtime you want to convert:', KB(...r.j.networks.map((n) => [B(`${NETLABEL[n.network] || n.network} — you get ${n.pct}%`, 't|n|' + n.network)]), [CANCEL]));
}

/* ---- exchange ---- */
async function exStart(c) {
  const r = await c.fn('exchange-info'); if (r.j.error) return fail(c, r);
  if (!r.j.enabled) return c.send('Exchange is not available right now.', REPLY_KB);
  await c.set({ flow: 'exchange', gmin: r.j.min, gmax: r.j.max });
  return c.send(`🌍 <b>Exchange</b>\nPay in a foreign currency and receive naira in your Exchange Wallet. Fee: ${r.j.fee_percent}%.\nChoose the currency:`, KB(...r.j.currencies.map((x) => [B(`${x.code} — ${x.country}`, 'g|c|' + x.code)]), [CANCEL]));
}

/* ---- withdraw ---- */
async function wdStart(c) {
  const w = (await c.fn('wallet-summary')).j; if (w.error) return fail(c, { j: w });
  return c.send(`🏦 <b>Withdraw</b>\nWhich wallet?\n(The Main Wallet is for buying services and cannot be withdrawn.)`, KB([B(`Exchange ${N(w.exchange)}`, 'w|w|exchange')], [B(`Airtime-to-Cash ${N(w.atc)}`, 'w|w|atc')], [CANCEL]));
}
async function bankList(c) {
  const items = (await c.fn('bank-accounts')).j.items || [];
  const t = items.length ? '🏦 <b>Your bank accounts</b>\n\n' + items.map((b) => `${esc(b.bank_name)} · ${esc(b.account_number)}\n${esc(b.account_name)}`).join('\n\n') : 'You have no saved bank account yet.';
  return c.send(t, KB(...items.map((b) => [B(`🗑 Remove ${b.bank_name} ${b.account_number}`, 'bk|del|' + b.id)]), [B('➕ Add bank account', 'bk|add')]));
}

/* ---- fund ---- */
async function fund(c) {
  const lines = [];
  const v = await c.api('/api/functions/get-virtual-account', {});
  if (v.j && v.j.account_number) lines.push(`<b>${esc(v.j.bank_name)}</b>\nAccount number: <code>${esc(v.j.account_number)}</code>\nName: ${esc(v.j.account_name)}`);
  const pv = await c.fn('pv-options');
  for (const a of ((pv.j && pv.j.accounts) || []).filter((x) => x.status === 'active')) lines.push(`<b>${esc(a.bank_name)}</b>\nAccount number: <code>${esc(a.account_number)}</code>\nName: ${esc(a.account_name)}`);
  if (!lines.length) return c.send('➕ <b>Fund Wallet</b>\nYour funding account number has not been created yet. Please open the app once, go to <b>Fund Wallet</b> and create it (an ID number is required). After that it will show here.', REPLY_KB);
  return c.send('➕ <b>Fund Wallet</b>\nTransfer money to the account below. Your Main Wallet is credited automatically.\n\n' + lines.join('\n\n'), REPLY_KB);
}

/* ---- history ---- */
const ICON = { successful: '✅', pending: '⏳', failed: '❌' };
async function history(c, offset) {
  const r = await c.fn('tx-list', { offset }); if (r.j.error) return fail(c, r);
  const items = r.j.items || []; if (!items.length) return c.send('You have no transactions yet.', REPLY_KB);
  const rows = items.slice(0, 10).map((t) => [B(`${ICON[t.status] || ''} ${t.direction === 'in' ? '+' : '-'}${N(t.amount)} · ${String(t.label || t.type).slice(0, 28)}`, 'h|d|' + t.id)]);
  const nav = []; if (offset > 0) nav.push(B('⬅ Newer', 'h|o|' + Math.max(0, offset - 10))); if (offset + 10 < r.j.total) nav.push(B('Older ➡', 'h|o|' + (offset + 10)));
  return c.send(`📜 <b>Transactions</b> (${offset + 1}-${offset + rows.length} of ${r.j.total})`, KB(...rows, nav));
}
async function txDetail(c, id) {
  const r = await c.fn('tx-detail', { id }); if (r.j.error) return fail(c, r);
  const t = r.j.transaction;
  let ref = ''; if (t.status === 'successful' && t.reference && /^(Token:|\[|\{)/.test(t.reference)) ref = '\n\n' + (t.reference.startsWith('Token:') ? '🔑 <code>' + esc(t.reference) + '</code>' : pinsText(t.reference));
  return c.send(`${ICON[t.status] || ''} <b>${esc(t.label || t.type)}</b>\nAmount: ${N(t.amount)}\nStatus: ${esc(t.status)}\nDate: ${esc(t.created_at)} (UTC)\nRef: <code>${esc(t.id.slice(0, 8))}</code>${ref}`, REPLY_KB);
}

/* ---- profile, referral, support, send money ---- */
async function profile(c) {
  const p = (await c.api('/api/profile', null, 'GET')).j.data || {}, w = (await c.fn('wallet-summary')).j || {};
  const t = `👤 <b>${esc(p.full_name || '')}</b>${p.is_agent ? ' ✅ Agent' : ''}\n@${esc(p.username || '')}\n📱 ${esc(p.phone || '')}\n🎁 Referral code: <code>${esc(p.referral_code || '')}</code>\n📅 Member since ${esc(String(p.created_at || '').slice(0, 10))}\n\n💰 Main ${N(w.main)} · Exchange ${N(w.exchange)} · A2C ${N(w.atc)}`;
  return c.send(t, KB([B('🏦 Bank accounts', 'bk|list')], [B('🔑 Change PIN', 'pf|pin'), B('🔒 Change password', 'pf|pw')], [B('📜 History', 'm|history'), B('🚪 Logout', 'm|logout')]));
}
async function referral(c) {
  const r = await c.fn('referral-summary'); if (r.j.error) return fail(c, r);
  const bot = await botUser(c.env), code = ((await c.api('/api/profile', null, 'GET')).j.data || {}).referral_code || '';
  const link = bot && code ? `https://t.me/${bot}?start=ref_${code}` : '';
  return c.send(`🎁 <b>Referral</b>\nYour code: <code>${esc(code)}</code>${link ? '\nShare this link:\n' + esc(link) : ''}\n${r.j.rule_text ? '\n' + esc(r.j.rule_text) : ''}\nEarned: <b>${N(r.j.earned)}</b>`, REPLY_KB);
}
async function support(c) {
  const a = (await c.fn('app-config')).j || {};
  return c.send('🆘 <b>Support</b>\n' + (a.support_whatsapp ? 'WhatsApp: ' + esc(a.support_whatsapp) + '\n' : '') + (a.support_email ? 'Email: ' + esc(a.support_email) + '\n' : '') + '\nYou can also open the app and chat with SHOYI, our assistant.', REPLY_KB);
}
async function sendStart(c) {
  await c.set({ flow: 'send', step: 's_to' });
  return c.send('💸 <b>Send Money</b>\nSend the <b>email, username or phone number</b> of the person you want to send to. They receive it in their Main Wallet.', KB([CANCEL]));
}
