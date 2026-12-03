// functions/_shared/tg.js
import { getDisplayName } from '../../shared/display-name.js'

const DEFAULT_TIMEOUT_MS = 15000;
const MEDIA_UPLOAD_TIMEOUT_MS = 45000;
const MAX_RETRY_ATTEMPTS = 3;
const MAX_NETWORK_RETRY_ATTEMPTS = 2;
const MAX_RETRY_AFTER_SECONDS = 25;
const RETRY_BACKOFF_MS = [500, 1500, 3000];
const RETRYABLE_SERVER_STATUSES = new Set([500, 502, 503, 504]);
const NO_TIMEOUT_RETRY_METHODS = new Set(['createForumTopic']);

function parseRetryAfterSeconds(errorObj) {
  const param = Number(errorObj?.parameters?.retry_after);
  if (Number.isFinite(param) && param > 0) return param;
  const match = /retry after\s+(\d+)/i.exec(String(errorObj?.description || ''));
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

async function parseErrorResponse(response) {
  const text = await response.text().catch(() => '');
  let description = text;
  let parameters;
  try {
    const error = JSON.parse(text);
    if (typeof error?.description === 'string') description = error.description;
    if (error?.parameters && typeof error.parameters === 'object') {
      parameters = error.parameters;
    }
  } catch {}
  const result = { ok: false, error_code: response.status, description };
  if (parameters) result.parameters = parameters;
  return result;
}

function getRetryDelayMs(method, result, attempt, networkAttempts) {
  if (attempt >= MAX_RETRY_ATTEMPTS) return null;
  const code = result?.error_code;
  if (code === 429) {
    const retryAfter = parseRetryAfterSeconds(result);
    if (retryAfter === null || retryAfter > MAX_RETRY_AFTER_SECONDS) return null;
    return retryAfter * 1000 + 200;
  }
  if (RETRYABLE_SERVER_STATUSES.has(code)) {
    if (code === 504 && NO_TIMEOUT_RETRY_METHODS.has(method)) return null;
    return RETRY_BACKOFF_MS[attempt] ?? RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1];
  }
  if (code === 0) {
    if (NO_TIMEOUT_RETRY_METHODS.has(method)) return null;
    if (networkAttempts >= MAX_NETWORK_RETRY_ATTEMPTS) return null;
    return RETRY_BACKOFF_MS[attempt] ?? RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1];
  }
  return null;
}

export class TG {
  static sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  constructor(token) {
    this.token = token;
    this.base  = `https://api.telegram.org/bot${token}`;
  }

  async _requestWithRetry(method, sendOnce) {
    let attempt = 0;
    let networkAttempts = 0;
    while (true) {
      let result;
      try {
        const r = await sendOnce();
        if (!r.ok) {
          result = await parseErrorResponse(r);
        } else {
          return await r.json();
        }
      } catch (e) {
        result = { ok: false, error_code: 0, description: e?.message || 'network error' };
      }

      const delayMs = getRetryDelayMs(method, result, attempt, networkAttempts);
      if (delayMs === null) return result;
      attempt += 1;
      if (result.error_code === 0) networkAttempts += 1;
      console.warn('[tg] retrying request', {
        method,
        attempt,
        error_code: result.error_code,
        delayMs,
        description: result.description,
      });
      await TG.sleep(delayMs);
    }
  }

  async call(method, body = {}) {
    const payload = JSON.stringify(body);
    return this._requestWithRetry(method, () => fetch(`${this.base}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    }));
  }

  sendMsg({ chatId, text, threadId, kb, parseMode = 'HTML', replyToMsgId }) {
    return this.call('sendMessage', {
      chat_id: chatId, text,
      message_thread_id: threadId,
      parse_mode: parseMode || undefined,
      disable_web_page_preview: true,
      reply_to_message_id: replyToMsgId,
      reply_markup: kb ? { inline_keyboard: kb } : undefined,
    });
  }

  sendPhoto({ chatId, fileId, url, caption, threadId, kb, parseMode = 'HTML' }) {
    return this.call('sendPhoto', {
      chat_id: chatId, photo: fileId || url, caption,
      message_thread_id: threadId, parse_mode: parseMode,
      reply_markup: kb ? { inline_keyboard: kb } : undefined,
    });
  }

  sendDocument({ chatId, fileId, url, caption, threadId, kb, parseMode = 'HTML' }) {
    return this.call('sendDocument', {
      chat_id: chatId, document: fileId || url, caption,
      message_thread_id: threadId, parse_mode: parseMode,
      reply_markup: kb ? { inline_keyboard: kb } : undefined,
    });
  }

  /**
   * 以 multipart 上传本地文件（Workers/Node 均支持 FormData + Blob）。
   * kind: 'photo' | 'document' | 'video' | 'audio' | 'animation' | 'voice'
   */
  async sendMediaUpload({ kind = 'document', chatId, blob, filename, caption, threadId, kb, parseMode = 'HTML' }) {
    const field = kind === 'photo' ? 'photo'
      : kind === 'video' ? 'video'
      : kind === 'audio' ? 'audio'
      : kind === 'animation' ? 'animation'
      : kind === 'voice' ? 'voice'
      : 'document';
    const method = kind === 'photo' ? 'sendPhoto'
      : kind === 'video' ? 'sendVideo'
      : kind === 'audio' ? 'sendAudio'
      : kind === 'animation' ? 'sendAnimation'
      : kind === 'voice' ? 'sendVoice'
      : 'sendDocument';
    const name = filename || (kind === 'photo' ? 'photo.jpg' : 'file.bin');

    return this._requestWithRetry(method, () => {
      const form = new FormData();
      form.append('chat_id', String(chatId));
      if (threadId != null && threadId !== '') form.append('message_thread_id', String(threadId));
      if (caption) {
        form.append('caption', String(caption));
        if (parseMode) form.append('parse_mode', parseMode);
      }
      if (kb) form.append('reply_markup', JSON.stringify({ inline_keyboard: kb }));
      form.append(field, blob, name);
      return fetch(`${this.base}/${method}`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(MEDIA_UPLOAD_TIMEOUT_MS),
      });
    });
  }

  /** Forward preserving "Forwarded from" header. */
  forwardMsg({ chatId, fromChatId, msgId, threadId }) {
    return this.call('forwardMessage', {
      chat_id: chatId, from_chat_id: fromChatId,
      message_id: msgId, message_thread_id: threadId,
    });
  }

  /** Copy without "Forwarded from" header — preserves all entities, media, etc. */
  copyMsg({ chatId, fromChatId, msgId, threadId }) {
    return this.call('copyMessage', {
      chat_id: chatId, from_chat_id: fromChatId,
      message_id: msgId, message_thread_id: threadId,
    });
  }

  setMessageReaction({ chatId, msgId, emoji = '✅', isBig = false }) {
    return this.call('setMessageReaction', {
      chat_id: chatId,
      message_id: msgId,
      reaction: [{ type: 'emoji', emoji }],
      is_big: isBig,
    });
  }

  deleteMsg({ chatId, msgId }) {
    return this.call('deleteMessage', {
      chat_id: chatId,
      message_id: msgId,
    });
  }

  editText({ chatId, msgId, text, kb, parseMode = 'HTML' }) {
    return this.call('editMessageText', {
      chat_id: chatId, message_id: msgId, text, parse_mode: parseMode,
      reply_markup: kb !== undefined ? { inline_keyboard: kb } : undefined,
    });
  }

  editCaption({ chatId, msgId, caption, kb, parseMode = 'HTML' }) {
    return this.call('editMessageCaption', {
      chat_id: chatId, message_id: msgId, caption, parse_mode: parseMode,
      reply_markup: kb !== undefined ? { inline_keyboard: kb } : undefined,
    });
  }

  editKb({ chatId, msgId, kb }) {
    return this.call('editMessageReplyMarkup', {
      chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: kb },
    });
  }

  answerCb({ id, text, alert = false }) {
    return this.call('answerCallbackQuery', { callback_query_id: id, text, show_alert: alert });
  }

  createTopic({ chatId, name }) {
    return this.call('createForumTopic', { chat_id: chatId, name });
  }

  editForumTopic({ chatId, threadId, name }) {
    return this.call('editForumTopic', {
      chat_id: chatId,
      message_thread_id: threadId,
      name,
    });
  }

  getUserProfilePhotos({ userId, limit = 1 }) {
    return this.call('getUserProfilePhotos', { user_id: userId, limit });
  }

  getFile({ fileId }) {
    return this.call('getFile', { file_id: fileId });
  }

  async fetchFile(filePath) {
    return fetch(`https://api.telegram.org/file/bot${this.token}/${filePath}`, { signal: AbortSignal.timeout(45000) });
  }

  /**
   * Set bot commands visible to users (BotCommandScopeDefault)
   * and optionally a larger set for chats where bot is admin.
   */
  setMyCommands({ commands, scope, languageCode }) {
    return this.call('setMyCommands', {
      commands,
      scope: scope || { type: 'default' },
      language_code: languageCode || '',
    });
  }

  deleteMyCommands({ scope, languageCode }) {
    return this.call('deleteMyCommands', {
      scope: scope || { type: 'default' },
      language_code: languageCode || '',
    });
  }

  /**
   * Set the menu button shown in the chat input for users.
   * type: 'default' | 'commands' | 'web_app'
   */
  setChatMenuButton({ chatId, menuButton } = {}) {
    return this.call('setChatMenuButton', {
      chat_id: chatId,
      menu_button: menuButton || { type: 'commands' },
    });
  }

  deleteForumTopic({ chatId, threadId }) {
    return this.call('deleteForumTopic', { chat_id: chatId, message_thread_id: threadId });
  }
  closeForumTopic({ chatId, threadId }) {
    return this.call('closeForumTopic', { chat_id: chatId, message_thread_id: threadId });
  }
  reopenForumTopic({ chatId, threadId }) {
    return this.call('reopenForumTopic', { chat_id: chatId, message_thread_id: threadId });
  }
  pinChatMessage({ chatId, msgId, disableNotification = true }) {
    return this.call('pinChatMessage', {
      chat_id: chatId,
      message_id: msgId,
      disable_notification: disableNotification,
    });
  }
  setWebhook({ url, secret }) {
    return this.call('setWebhook', {
      url, secret_token: secret,
      allowed_updates: ['message', 'callback_query'],
    });
  }

  deleteWebhook({ dropPendingUpdates = false } = {}) {
    return this.call('deleteWebhook', {
      drop_pending_updates: dropPendingUpdates,
    });
  }

  getMe()         { return this.call('getMe'); }
  getChat(chatId) { return this.call('getChat', { chat_id: chatId }); }

  /** Ban a user from a group. */
  banChatMember({ chatId, userId }) {
    return this.call('banChatMember', { chat_id: chatId, user_id: userId });
  }
}

export const esc = t =>
  String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const name = (u, options = {}) =>
  getDisplayName(u, {
    stripZalgo: options?.stripZalgo === true,
    fallback: options?.fallback || '',
  });

export const msgType = m => {
  if (m.text)           return 'text';
  if (m.photo)          return 'photo';
  if (m.video)          return 'video';
  if (m.audio)          return 'audio';
  if (m.voice)          return 'voice';
  if (m.video_note)     return 'video_note';
  if (m.document)       return 'document';
  if (m.sticker)        return 'sticker';
  if (m.animation)      return 'animation';
  if (m.contact)        return 'contact';
  if (m.location)       return 'location';
  if (m.poll)           return 'poll';
  if (m.venue)          return 'venue';
  if (m.dice)           return 'dice';
  return 'other';
};

/** 从 Telegram message 提取最大质量 file_id（用于网页预览） */
export function extractFileId(m) {
  if (!m || typeof m !== 'object') return null
  if (Array.isArray(m.photo) && m.photo.length) {
    return m.photo[m.photo.length - 1]?.file_id || null
  }
  if (m.sticker?.file_id) return m.sticker.file_id
  if (m.animation?.file_id) return m.animation.file_id
  if (m.document?.file_id) return m.document.file_id
  if (m.video?.file_id) return m.video.file_id
  if (m.video_note?.file_id) return m.video_note.file_id
  if (m.voice?.file_id) return m.voice.file_id
  if (m.audio?.file_id) return m.audio.file_id
  return null
}

/**
 * 媒体消息 content 打包：file_id + 可选 caption
 * 格式：file_id 或 file_id\\ncaption
 */
export function packMediaContent(fileId, caption = '') {
  const id = String(fileId || '').trim()
  const cap = String(caption || '')
  if (!id) return cap
  return cap ? `${id}\n${cap}` : id
}

export function unpackMediaContent(content) {
  const s = String(content || '')
  if (!s) return { fileId: '', caption: '' }
  const i = s.indexOf('\n')
  if (i < 0) return { fileId: s, caption: '' }
  return { fileId: s.slice(0, i), caption: s.slice(i + 1) }
}
