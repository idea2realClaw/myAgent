// ============================================================
// Feishu (Lark) Channel Handler
// 支持：单聊(p2p) + 群聊 ；统一 UTF-8 收发 + 乱码自愈
// 直接调用 HTTP API（不依赖 SDK）
// ============================================================
//
// 设计要点（2026-09-11 重写，一次解决「乱码」与「单聊没反应」两类问题）
//
// 1) 编码（乱码根治）
//    - 出站：所有文本先过 sanitizeText()，把「UTF-8 字节被按
//      Latin-1/Windows-1252 解码」的乱码还原（如 æŸ¥çœ‹ → 查看）。
//    - 线格式：请求体显式 Buffer.from(json, 'utf8')，并显式声明
//      `Content-Type: application/json; charset=utf-8` —— 不依赖任何
//      默认编码推断，杜绝「对端按单字节字符集解码」。
//    - 入站：用户消息同样过一遍，避免把乱码喂给模型再原样吐回来。
//
// 2) 单聊 / 群聊
//    - 按 chat_type 路由：群聊 → receive_id_type=chat_id；
//      单聊(p2p) → receive_id_type=open_id（发给 sender）。
//    - 优先「回复原消息」（保持会话串联），失败自动降级到按目标发送。
//    - ⚠️ 单聊收不到事件时，99% 是开放平台权限问题（不是代码）：
//      需要开通 `im:message.p2p_msg:readonly`（读取用户发给机器人的单聊消息）
//      并重新发布版本；只有 `im:message.group_at_msg:readonly` 时，
//      飞书只推送群聊里 @机器人 的消息。
//      用 /api/channels/feishu/diagnostics 看最近事件里有没有 p2p，
//      就能立刻区分「事件没来」还是「代码没回」。
//
// 3) 长回答按飞书单条上限切分（4000 字符）后再发。
//
// 4) 最近事件环形缓冲（诊断用），不落敏感明文。
// ============================================================

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

import { sanitizeText, analyzeText, splitText } from '../text-encoding.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, '..', '..');
const CONFIG_FILE = path.join(ROOT_DIR, 'config.json');

// 飞书单条消息安全上限（官方 4000 字符，留余量）
const FEISHU_TEXT_LIMIT = 3500;

// 收到单聊消息所必需的事件/权限（写在这里，出问题时日志和诊断接口会提示）
const FEISHU_SCOPES_HINT = {
  p2p: 'im:message.p2p_msg:readonly（读取用户发给机器人的单聊消息）',
  group: 'im:message.group_at_msg:readonly（接收群聊中@机器人消息）',
  send: 'im:message:send_as_bot（以应用身份发消息）',
  reply: 'im:message:send_as_bot + im:message:readonly',
  note: '只开通了群聊 @ 权限时，飞书不会给单聊推事件 —— 表现为「群里能回复、私聊完全没反应」。补权限后必须重新发布应用版本。',
};

// ============================================================
// Broadcaster for sending logs to WebSocket clients
// ============================================================

let logBroadcaster = null;

export function setBroadcaster(fn) {
  logBroadcaster = fn;
  console.log('[Feishu] ✅ Broadcaster set successfully');
  if (logBroadcaster) {
    logBroadcaster('info', '[Feishu] ✅ 飞书日志广播器已启用，日志将实时显示到前端');
  }
}

// Helper: send log to frontend via broadcaster
function feishuLog(level, message, data = null) {
  const formatted = `[Feishu] ${message}`;
  if (data) {
    console[level](formatted, data);
  } else {
    console[level](formatted);
  }

  if (logBroadcaster) {
    try {
      logBroadcaster(level, message, data);
    } catch (err) {
      console.error('[Feishu] Failed to broadcast log:', err.message);
    }
  }
}

// ============================================================
// 诊断：最近事件环形缓冲
// ============================================================

const RECENT_EVENT_LIMIT = 30;
const recentEvents = [];
let lastError = null;
const counters = { webhook: 0, message: 0, p2p: 0, group: 0, replyOk: 0, replyFail: 0 };

function rememberEvent(entry) {
  recentEvents.unshift({ at: new Date().toISOString(), ...entry });
  if (recentEvents.length > RECENT_EVENT_LIMIT) recentEvents.pop();
}

function previewText(text, max = 60) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  const oneLine = s.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

// ============================================================
// Configuration
// ============================================================

let feishuConfig = {
  enabled: true,  // Default: enable Feishu channel
  appId: '',
  appSecret: '',
  verificationToken: '',
  encryptKey: '',
  domain: 'https://open.feishu.cn', // Feishu China
};

let tenantAccessToken = null;
let tokenExpireTime = 0;

// Load config from config.json
function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (config.feishu) {
        feishuConfig = { ...feishuConfig, ...config.feishu };
      }
    }
  } catch (err) {
    feishuLog('error', '[Feishu] Failed to load config:', err.message);
  }
  return feishuConfig;
}

function saveConfig(config) {
  try {
    let fullConfig = {};
    if (fs.existsSync(CONFIG_FILE)) {
      fullConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    }
    fullConfig.feishu = { ...feishuConfig, ...config };
    feishuConfig = fullConfig.feishu;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(fullConfig, null, 2), 'utf8');
    feishuLog('info', '[Feishu] Config saved');
  } catch (err) {
    feishuLog('error', '[Feishu] Failed to save config:', err.message);
  }
}

// ============================================================
// Get Tenant Access Token
// ============================================================

async function getTenantAccessToken() {
  if (tenantAccessToken && Date.now() < tokenExpireTime) {
    feishuLog('debug', '使用缓存的 tenant access token');
    return tenantAccessToken;
  }

  if (!feishuConfig.appId || !feishuConfig.appSecret) {
    feishuLog('error', '缺少飞书凭据', { appId: feishuConfig.appId, hasSecret: !!feishuConfig.appSecret });
    throw new Error('Feishu appId and appSecret not configured');
  }

  const url = `${feishuConfig.domain}/open-apis/auth/v3/tenant_access_token/internal`;

  feishuLog('info', '📤 发送请求: 获取 Tenant Access Token', { url });

  // 统一用 fetch（与其余出站调用一致），显式 UTF-8 + charset
  const payload = Buffer.from(JSON.stringify({
    app_id: feishuConfig.appId,
    app_secret: feishuConfig.appSecret,
  }), 'utf8');

  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': payload.length,
    },
    body: payload,
  });

  const raw = await resp.text();
  let result;
  try {
    result = JSON.parse(raw);
  } catch {
    lastError = `token parse: HTTP ${resp.status}`;
    feishuLog('error', '解析响应失败', { status: resp.status, preview: previewText(raw, 120) });
    throw new Error(`Failed to parse token response: HTTP ${resp.status}`);
  }

  feishuLog('info', '📥 收到响应: 获取 Tenant Access Token', {
    code: result.code,
    msg: result.msg,
    hasToken: !!result.tenant_access_token,
  });

  if (result.code !== 0) {
    lastError = `token: ${result.msg} (code: ${result.code})`;
    feishuLog('error', '获取 access token 失败', { code: result.code, msg: result.msg });
    throw new Error(`Failed to get access token: ${result.msg || 'Unknown error'} (code: ${result.code})`);
  }

  tenantAccessToken = result.tenant_access_token;
  tokenExpireTime = Date.now() + (result.expire - 300) * 1000; // 5 min buffer

  feishuLog('info', '✅ Tenant access token 获取成功');
  return tenantAccessToken;
}

// Test connection to Feishu API
async function testConnection() {
  tenantAccessToken = null;
  tokenExpireTime = 0;
  try {
    await getTenantAccessToken();
    return { success: true, message: '连接成功！' };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ============================================================
// Feishu API Helper
// ============================================================

async function feishuApi(apiPath, method = 'POST', body = null) {
  const token = await getTenantAccessToken();
  const url = `${feishuConfig.domain}${apiPath}`;

  const headers = {
    'Authorization': `Bearer ${token}`,
    'Accept': 'application/json',
  };

  let payload;
  if (body && (method === 'POST' || method === 'PATCH' || method === 'PUT')) {
    // 显式 UTF-8 字节 + 显式 charset：乱码问题的第一道防线
    payload = Buffer.from(JSON.stringify(body), 'utf8');
    headers['Content-Type'] = 'application/json; charset=utf-8';
    headers['Content-Length'] = payload.length;
  }

  feishuLog('debug', `📤 Feishu API 请求`, {
    method,
    url,
    bytes: payload ? payload.length : 0,
    preview: body ? previewText(JSON.stringify(body), 160) : null,
  });

  const resp = await fetch(url, { method, headers, body: payload });
  const raw = await resp.text();

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    lastError = `http ${resp.status}: ${previewText(raw, 160)}`;
    throw new Error(`Feishu API 返回非 JSON (HTTP ${resp.status}): ${previewText(raw, 200)}`);
  }

  feishuLog('debug', `📥 Feishu API 响应`, { path: apiPath, code: data.code, msg: data.msg });

  // 飞书统一用 code === 0 表示成功（旧代码用 data.success 判断，永远为 undefined →
  // 每次调用都误判失败，导致「消息发出去但流程被当成失败」，最终回答发不出去）
  if (data.code !== 0 && data.code !== undefined) {
    lastError = `api ${apiPath}: ${data.msg} (code: ${data.code})`;
    throw new Error(`Feishu API error: ${data.msg} (code: ${data.code})`);
  }

  return data;
}

// ============================================================
// 发送 / 回复 / 更新（所有文本在此统一过编码卫生层）
// ============================================================

/**
 * 发送文本给某个 chat（群聊）
 * @returns {Promise<string>} message_id
 */
async function sendMessage(chatId, text) {
  const clean = sanitizeText(text, { collapseBlankLines: true });
  assertClean(clean, 'sendMessage(chat_id)');
  const data = await feishuApi('/open-apis/im/v1/messages?receive_id_type=chat_id', 'POST', {
    receive_id: chatId,
    content: JSON.stringify({ text: clean }),
    msg_type: 'text',
  });
  return data.data?.message_id;
}

/**
 * 发送文本给某个用户（单聊，p2p）—— 用 open_id 作为 receive_id
 * @returns {Promise<string>} message_id
 */
async function sendToOpenId(openId, text) {
  const clean = sanitizeText(text, { collapseBlankLines: true });
  assertClean(clean, 'sendMessage(open_id)');
  const data = await feishuApi('/open-apis/im/v1/messages?receive_id_type=open_id', 'POST', {
    receive_id: openId,
    content: JSON.stringify({ text: clean }),
    msg_type: 'text',
  });
  return data.data?.message_id;
}

/**
 * 回复某条消息（群聊 / 单聊都可用，能保持会话串联）
 */
async function replyMessage(messageId, text) {
  const clean = sanitizeText(text, { collapseBlankLines: true });
  assertClean(clean, 'replyMessage');
  const data = await feishuApi(`/open-apis/im/v1/messages/${messageId}/reply`, 'POST', {
    content: JSON.stringify({ text: clean }),
    msg_type: 'text',
  });
  return data.data?.message_id;
}

/**
 * 更新（改写）已发送的消息 —— 用于「思考中...」原地变成最终回答
 */
async function updateMessage(messageId, text) {
  const clean = sanitizeText(text, { collapseBlankLines: true });
  assertClean(clean, 'updateMessage');
  await feishuApi(`/open-apis/im/v1/messages/${messageId}`, 'PATCH', {
    content: JSON.stringify({ text: clean }),
  });
  return true;
}

// 出站文本体检：既是防线也是证据（发现乱码就在日志里点名，便于定位上游）
function assertClean(text, where) {
  const stats = analyzeText(text);
  if (stats.mojibake > 0 || stats.replacement > 0) {
    feishuLog('warn', `⚠️ ${where} 出站文本仍含可疑编码特征`, {
      mojibake: stats.mojibake,
      replacement: stats.replacement,
      preview: previewText(text, 80),
    });
  }
  return text;
}

// ============================================================
// 路由：群聊 / 单聊
// ============================================================

function isGroupChatType(chatType) {
  const ct = String(chatType || '').toLowerCase();
  return ct === 'group' || ct === 'topic' || ct === 'topic_group' || ct === 'thread';
}

/**
 * 把一段文本投递到正确的目标：
 *   1. 优先「回复原消息」（群聊/单聊都支持，保持在同一会话里）
 *   2. 失败则按类型降级：群聊 → chat_id；单聊 → open_id（发给 sender）
 */
async function deliverText({ chatType, chatId, senderOpenId, messageId }, text) {
  const errors = [];

  if (messageId) {
    try {
      const id = await replyMessage(messageId, text);
      counters.replyOk += 1;
      return id;
    } catch (err) {
      counters.replyFail += 1;
      errors.push(`reply: ${err.message}`);
      feishuLog('warn', '回复原消息失败，降级为按目标发送', { error: err.message });
    }
  }

  if (isGroupChatType(chatType) && chatId) {
    try {
      return await sendMessage(chatId, text);
    } catch (err) {
      errors.push(`chat: ${err.message}`);
    }
  }

  if (senderOpenId) {
    try {
      return await sendToOpenId(senderOpenId, text);
    } catch (err) {
      errors.push(`open_id: ${err.message}`);
    }
  } else if (chatId) {
    try {
      return await sendMessage(chatId, text);
    } catch (err) {
      errors.push(`chat: ${err.message}`);
    }
  }

  throw new Error(`全部投递方式失败: ${errors.join(' | ')}`);
}

// ============================================================
// Webhook Handler
// ============================================================

function verifySignature(rawBody, timestamp, nonce, signature) {
  if (!feishuConfig.encryptKey || !signature) return true; // 未开启签名校验

  const body = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(String(rawBody ?? ''), 'utf8');

  // 飞书官方算法：sha256(timestamp + nonce + encrypt_key + body)
  const expected = crypto
    .createHash('sha256')
    .update(Buffer.concat([
      Buffer.from(String(timestamp ?? ''), 'utf8'),
      Buffer.from(String(nonce ?? ''), 'utf8'),
      Buffer.from(String(feishuConfig.encryptKey), 'utf8'),
      body,
    ]))
    .digest('hex');

  try {
    return crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(String(signature), 'utf8'));
  } catch {
    return false;
  }
}

/**
 * 解密事件推送（应用开启了「加密 Key」时，body 是 {encrypt: "..."}）。
 * AES-256-CBC，key = sha256(encryptKey)，IV = base64 解码后的前 16 字节，PKCS7 padding。
 */
function decryptEventPayload(encrypt) {
  if (!feishuConfig.encryptKey) {
    throw new Error('收到加密事件，但未配置 encryptKey');
  }
  const key = crypto.createHash('sha256').update(String(feishuConfig.encryptKey), 'utf8').digest();
  const raw = Buffer.from(String(encrypt), 'base64');
  const iv = raw.subarray(0, 16);
  const cipher = raw.subarray(16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  const plain = Buffer.concat([decipher.update(cipher), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

// Message processor callback
let messageProcessor = null;

function setMessageProcessor(processor) {
  messageProcessor = processor;
}

// Handle webhook event
async function handleWebhookEvent(event) {
  const eventType = event?.header?.event_type;
  feishuLog('info', '========== Handling Event ==========');
  feishuLog('info', `Event type: ${eventType}`);

  const { header, event: eventData } = event;

  if (feishuConfig.verificationToken && header?.token !== feishuConfig.verificationToken) {
    lastError = 'invalid verification token';
    feishuLog('warn', 'Invalid verification token');
    return { error: 'Invalid token' };
  }

  if (eventType === 'im.message.receive_v1') {
    await handleMessageReceive(eventData);
  } else {
    feishuLog('info', `Unhandled event type: ${eventType}`);
  }

  return { success: true };
}

// Handle message receive
async function handleMessageReceive(event) {
  feishuLog('info', '========== Received Message ==========');

  const senderOpenId = event?.sender?.sender_id?.open_id;
  const messageId = event?.message_id;
  const chatId = event?.chat_id;
  const chatType = event?.chat_type; // 'p2p' | 'group'
  const msgType = event?.msg_type;

  counters.message += 1;
  if (isGroupChatType(chatType)) counters.group += 1;
  else counters.p2p += 1;

  feishuLog('info', `Message metadata`, { senderOpenId, messageId, chatId, chatType, msgType });

  let content = '';
  try {
    const parsed = JSON.parse(event?.content || '{}');
    content = parsed.text || '';
  } catch {
    content = event?.content || '';
  }

  // 入站也过一遍编码卫生层：用户消息若带乱码（多半是上游转发/复制造成），
  // 不要原样喂给模型，否则回答里会跟着复现。
  content = sanitizeText(content);

  rememberEvent({
    type: 'message',
    chatType: isGroupChatType(chatType) ? 'group' : 'p2p',
    chatId,
    senderOpenId,
    msgType,
    preview: previewText(content),
  });

  if (!content.trim()) {
    feishuLog('warn', 'Empty message, skipping');
    return;
  }

  feishuLog('info', `💬 Message from ${senderOpenId} (${chatType || 'p2p'}): "${previewText(content, 120)}"`);
  feishuLog('info', `messageProcessor exists: ${!!messageProcessor}`);

  // Step 1: 先回「思考中...」（原地更新用）
  let thinkingMessageId = null;
  try {
    thinkingMessageId = await deliverText({ chatType, chatId, senderOpenId, messageId }, '思考中...');
    feishuLog('info', `✅ Sent thinking reply`, { thinkingMessageId });
  } catch (err) {
    lastError = `thinking: ${err.message}`;
    feishuLog('error', `Failed to send thinking reply`, { error: err.message });
  }

  if (!messageProcessor) {
    feishuLog('warn', `No message processor set`);
    if (thinkingMessageId) {
      try { await updateMessage(thinkingMessageId, 'Agent 未就绪，请稍后再试。'); } catch { /* ignore */ }
    }
    return;
  }

  // Step 2: 交给 Agent 处理
  let answer;
  try {
    feishuLog('info', `🤖 Calling messageProcessor...`);
    answer = await messageProcessor(content, {
      channel: 'feishu',
      senderOpenId,
      messageId,
      chatId,
      chatType,
    });
    feishuLog('info', `✅ messageProcessor response received`, { responseLength: answer?.length });
  } catch (err) {
    lastError = `processor: ${err.message}`;
    feishuLog('error', `Failed to process message`, { error: err.message, stack: err.stack });
    if (thinkingMessageId) {
      try { await updateMessage(thinkingMessageId, `处理失败: ${err.message}`); } catch { /* ignore */ }
    }
    return;
  }

  // Step 3: 把「思考中...」原地换成最终回答；过长则切分续发
  const clean = sanitizeText(answer, { collapseBlankLines: true });
  if (!clean) {
    feishuLog('warn', 'Agent 返回空答案');
    if (thinkingMessageId) {
      try { await updateMessage(thinkingMessageId, '（Agent 没有返回内容，请重试）'); } catch { /* ignore */ }
    }
    return;
  }

  const parts = splitText(clean, FEISHU_TEXT_LIMIT);
  const target = { chatType, chatId, senderOpenId, messageId };

  try {
    if (thinkingMessageId) {
      await updateMessage(thinkingMessageId, parts[0]);
      feishuLog('info', `✅ Updated thinking message with response`, { parts: parts.length });
      for (const part of parts.slice(1)) {
        await deliverText(target, part);
      }
    } else {
      // 占位消息没发成功（例如权限/接口异常）：直接用最终回答投递
      for (const part of parts) await deliverText(target, part);
    }
    rememberEvent({ type: 'reply', chatType: isGroupChatType(chatType) ? 'group' : 'p2p', ok: true, preview: previewText(clean) });
  } catch (err) {
    lastError = `deliver: ${err.message}`;
    feishuLog('error', `Failed to deliver answer`, { error: err.message });
    rememberEvent({ type: 'reply', chatType: isGroupChatType(chatType) ? 'group' : 'p2p', ok: false, error: err.message });
  }
}

// ============================================================
// Create Webhook Middleware for Express
// ============================================================

function createWebhookMiddleware() {
  return async (req, res) => {
    try {
      const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');
      let event = req.body;

      counters.webhook += 1;
      feishuLog('info', '========== Webhook Received ==========');
      feishuLog('info', 'Webhook body received', { eventType: event?.type, encrypted: !!event?.encrypt });

      // 1) 加密事件：先解密
      if (event && typeof event === 'object' && event.encrypt) {
        try {
          event = decryptEventPayload(event.encrypt);
          feishuLog('info', '🔓 已解密加密事件', { eventType: event?.header?.event_type || event?.type });
        } catch (err) {
          lastError = `decrypt: ${err.message}`;
          feishuLog('error', '解密事件失败（检查配置里的 Encrypt Key 是否与开放平台一致）', { error: err.message });
          return res.status(400).json({ error: 'decrypt failed' });
        }
      }

      // 2) URL 校验
      if (event?.type === 'url_verification') {
        feishuLog('info', 'URL verification challenge received');
        return res.json({ challenge: event.challenge });
      }

      // 3) 签名校验（仅在配置了 Encrypt Key 且带签名头时生效）
      const signature = req.headers['x-lark-signature'];
      const timestamp = req.headers['x-lark-request-timestamp'];
      const nonce = req.headers['x-lark-request-nonce'];
      if (feishuConfig.encryptKey && signature) {
        if (!verifySignature(rawBody, timestamp, nonce, signature)) {
          lastError = 'invalid signature';
          feishuLog('warn', 'Invalid webhook signature —— 若事件仍能收到，请核对配置里的 Encrypt Key');
          return res.status(403).json({ error: 'Invalid signature' });
        }
      }

      // 4) 异步处理，3 秒内先返回（飞书要求）
      handleWebhookEvent(event).catch((err) => {
        lastError = `event: ${err.message}`;
        feishuLog('error', `Event handling error: ${err.message}`);
        feishuLog('error', `Error stack`, { stack: err.stack });
      });

      res.json({ success: true });
    } catch (err) {
      lastError = `webhook: ${err.message}`;
      feishuLog('error', `Webhook error: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  };
}

// ============================================================
// Status / Diagnostics
// ============================================================

function getStatus() {
  return {
    enabled: feishuConfig.enabled,
    domain: feishuConfig.domain,
    hasCredentials: !!(feishuConfig.appId && feishuConfig.appSecret),
    hasToken: !!tenantAccessToken,
  };
}

/**
 * 诊断信息：出问题时先看这个
 *   - 群里能回、单聊没反应：看 counters.p2p 是不是 0
 *       = 0  → 事件根本没送到（去开放平台补 im:message.p2p_msg:readonly 并重新发布版本）
 *       > 0  → 事件来了但投递失败，看 lastError / recentEvents
 */
function getDiagnostics() {
  return {
    counters: { ...counters },
    lastError,
    recentEvents,
    scopesHint: FEISHU_SCOPES_HINT,
    textEncoding: {
      inbound: 'sanitizeText()',
      outbound: 'sanitizeText() + Content-Type: application/json; charset=utf-8 + Buffer(utf8)',
    },
  };
}

// ============================================================
// Export
// ============================================================

loadConfig();

export {
  loadConfig,
  saveConfig,
  sendMessage,
  sendToOpenId,
  replyMessage,
  updateMessage,
  setMessageProcessor,
  createWebhookMiddleware,
  handleWebhookEvent,
  getStatus,
  getDiagnostics,
  testConnection,
  feishuConfig,
  FEISHU_SCOPES_HINT,
};
