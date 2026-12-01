/**
 * Виджет «РФ-Мессенджер»: каналы мессенджеров, их статусы и подключение (только администратор).
 * Без фреймворков: одна страница настроек, рисуется в окне интеграции и на странице advanced_settings.
 */
import { ChatApi, openChatWindow } from './chat.ts';
import { mountInbox } from './inbox.ts';
import { openTemplatesManager } from './templates-ui.ts';

declare const __API_URL__: string;

export interface AmoWidgetSelf {
  get_settings(): { widget_code: string; [key: string]: unknown };
  /** Где открыт виджет: lcard — карточка сделки, ccard — карточка контакта, код раздела — страница левого меню. */
  system?(): { area?: string };
  /** Счётчик у пункта левого меню (amoCRM, left_menu). */
  set_badge?(count: number | string): void;
  /** Блок виджета в правой панели карточки. */
  render_template?(opts: { caption: { class_name: string }; body: string; render: string }): void;
  /** amo добавляет заголовок X-Auth-Token (одноразовый JWT интеграции). */
  $authorizedAjax(opts: { url: string; method?: string; data?: string; contentType?: string; dataType?: string }): PromiseLike<unknown>;
}

export interface DiagView {
  version: string;
  now: string;
  boot: { api: string | null; connectors: string | null };
  proxy: { proxy?: string; proxyActive?: string; proxyCheckedAt?: string | null; proxyLatencyMs?: number | null };
  channels: { id: number; kind: string; kindText: string; status: string; statusText: string; detail: string | null; updatedAt: string }[];
  queues: { name: string; waiting: number; active: number; delayed: number; failed: number; oldestWaitingSec: number }[];
  stats: { channelId: number; kind: string; total: number; sent: number; failed: number; queued: number; p50Ms: number | null; p95Ms: number | null }[];
  recent: { at: string; process: string; level: string; msg: string; data: Record<string, unknown> }[];
  tickets: { ticket: string; status: string; error?: string }[];
}

/** Текст «Диагностики» для пересылки разработчику: коротко и без личных данных. */
export function diagText(d: DiagView): string {
  const t = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) : '—');
  const lines = [
    `Rf Messenger — диагностика ${t(d.now)} МСК, версия сервера ${d.version}`,
    `Запуск api: ${t(d.boot.api)}; connectors: ${t(d.boot.connectors)}; прокси: ${d.proxy.proxy ?? '—'}${d.proxy.proxyActive ? ` (${d.proxy.proxyActive})` : ''}`,
    '',
    'Каналы:',
    ...d.channels.map((c) => `  #${c.id} ${c.kindText}: ${c.statusText}${c.detail ? ` — ${c.detail}` : ''} (создан ${t(c.updatedAt)})`),
    '',
    'Очереди:',
    ...d.queues.map((q) => `  ${q.name}: ждут ${q.waiting}, выполняется ${q.active}, отложено ${q.delayed}, упало ${q.failed}${q.oldestWaitingSec ? `, самая старая ждёт ${q.oldestWaitingSec} с` : ''}`),
    '',
    'Исходящие за сутки:',
    ...(d.stats.length ? d.stats.map((s) => `  канал #${s.channelId} (${s.kind}): всего ${s.total}, отправлено ${s.sent}, ошибок ${s.failed}, в очереди ${s.queued}, медиана ${s.p50Ms ?? '—'} мс, 95 % ${s.p95Ms ?? '—'} мс`) : ['  нет']),
    '',
    'Последние «Написать»:',
    ...(d.tickets.length ? d.tickets.map((x) => `  ${x.ticket}: ${x.status}${x.error ? ` — ${x.error}` : ''}`) : ['  нет']),
    '',
    `Последние сбои (${d.recent.length}):`,
    ...d.recent.map((r) => `  ${t(r.at)} [${r.process} ${r.level}] ${r.msg} ${JSON.stringify(r.data)}`),
  ];
  return lines.join('\n');
}

export interface ChannelView {
  id: number;
  kind: string;
  kindText: string;
  title: string;
  status: 'starting' | 'connected' | 'no_phone' | 'session_ended' | 'error';
  statusText: string;
  statusDetail: string | null;
  createdAt: string;
}

export interface WaQrView {
  status: ChannelView['status'];
  /** Telegram личный: включена двухэтапная проверка, нужен пароль. */
  needPassword?: boolean;
  statusText: string;
  statusDetail: string | null;
  title: string;
  /** SVG QR-кода, сгенерированный нашим сервером; null — QR сейчас нет. */
  svg: string | null;
}

export interface StatusView {
  amojo: { configured: boolean; connected: boolean };
  /** Доступ интеграции к amoCRM (OAuth) — нужен для «Написать первым». */
  oauth?: { configured: boolean; connected: boolean; url: string };
  channels: ChannelView[];
}

declare global {
  interface Window {
    APP?: { constant?: (name: string) => unknown };
    AMOCRM?: { constant?: (name: string) => unknown };
  }
}

/** amojo_id аккаунта — нужен для подключения нашего канала чатов к аккаунту. */
export function amojoAccountId(w: Window = window): string | null {
  const account = (w.APP?.constant?.('account') ?? w.AMOCRM?.constant?.('account')) as { amojo_id?: unknown } | undefined;
  return typeof account?.amojo_id === 'string' ? account.amojo_id : null;
}

export interface ComposeView {
  channels: {
    id: number;
    kind: string;
    kindText: string;
    title: string;
    connected: boolean;
    /** VK и MAX: написать можно только тем, кто уже писал, — выбор из чатов канала. */
    byChat?: boolean;
    chats?: { id: number; title: string }[];
  }[];
  contacts: { id: number; name: string; phones: string[] }[];
  error?: string;
}

/** Данные формы подключения канала с ключами. */
export type ChannelCreate =
  | { kind: 'telegram_bot'; token: string }
  | { kind: 'max'; token: string }
  | { kind: 'vk'; token: string; groupId: string }
  | { kind: 'max_phone'; idInstance: string; apiTokenInstance: string; apiUrl?: string }
  | { kind: 'avito'; clientId: string; clientSecret: string; userId: string };

/**
 * Понятный текст ошибки запроса к нашему API (п. 4.4): причина из ответа сервиса, иначе — по HTTP-коду;
 * «Сервис мессенджеров недоступен» — только когда ответа нет совсем.
 */
export function describeAjaxError(err: unknown): string {
  const e = err as { responseJSON?: { error?: string }; responseText?: string; status?: number; statusText?: string } | null;
  const fromBody = e?.responseJSON?.error;
  if (fromBody) return fromBody;
  const status = Number(e?.status ?? 0);
  if (!status) return 'Нет ответа от сервиса мессенджеров: проверьте связь или подождите минуту и повторите';
  if (status === 504 || status === 524) return 'Сервис мессенджеров не ответил вовремя (HTTP 504) — повторите через минуту';
  if (status === 502 || status === 503) return `Сервис мессенджеров перезапускается или недоступен (HTTP ${status}) — повторите через минуту`;
  if (status === 401) return 'Сессия amoCRM устарела — обновите страницу';
  if (status === 403) return 'Нет прав на это действие (HTTP 403)';
  if (status === 404) return 'Не найдено (HTTP 404)';
  if (status === 413) return 'Файл слишком большой (HTTP 413)';
  if (status === 429) return 'Слишком много запросов — подождите немного (HTTP 429)';
  const text = typeof e?.responseText === 'string' && e.responseText.length < 200 && !/^\s*</.test(e.responseText) ? `: ${e.responseText}` : '';
  return `Ошибка сервиса мессенджеров (HTTP ${status})${text}`;
}

export class MessengerApi {
  constructor(
    private readonly self: AmoWidgetSelf,
    private readonly base: string,
  ) {}

  /** Запрос к нашему API с токеном amoCRM (X-Auth-Token добавляет amo). */
  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    try {
      return (await this.self.$authorizedAjax({
        url: new URL(path, this.base).toString(),
        method,
        ...(body === undefined ? {} : { data: JSON.stringify(body), contentType: 'application/json' }),
        dataType: 'json',
      })) as T;
    } catch (err) {
      throw new Error(describeAjaxError(err));
    }
  }

  status() {
    return this.call<StatusView>('GET', '/widget/v1/status');
  }
  /** Диагностика: версия, каналы, очереди, последние сбои, талоны «Написать» (без телефонов и текстов). */
  diag() {
    return this.call<DiagView>('GET', '/widget/v1/diag');
  }
  connectAmojo(amojoAccountId: string) {
    return this.call<{ connected: boolean }>('POST', '/widget/v1/amojo/connect', { amojoAccountId });
  }
  addTelegramBot(token: string) {
    return this.addChannel({ kind: 'telegram_bot', token });
  }
  addChannel(body: ChannelCreate) {
    return this.call<{ id: number; status?: string }>('POST', '/widget/v1/channels', body);
  }
  addWhatsApp() {
    return this.call<{ id: number }>('POST', '/widget/v1/channels', { kind: 'whatsapp' });
  }
  addTelegramUser() {
    return this.call<{ id: number }>('POST', '/widget/v1/channels', { kind: 'telegram_user' });
  }
  telegramPassword(id: number, password: string) {
    return this.call<{ accepted: boolean }>('POST', `/widget/v1/channels/${id}/password`, { password });
  }
  compose(q: { leadId?: number; contactId?: number }) {
    const qs = q.leadId ? `leadId=${q.leadId}` : `contactId=${q.contactId ?? 0}`;
    return this.call<ComposeView>('GET', `/widget/v1/compose?${qs}`);
  }
  /** «Написать первым»: ответ сразу — талон; результат — startStatus (п. 4.1). */
  startChat(body: { channelId: number; contactId: number; phone?: string; chatId?: number; text: string }) {
    // v=2: сервер отвечает талоном сразу, результат — awaitStart (старый виджет без v=2 ждёт результат в запросе).
    return this.call<{ ticket: string }>('POST', '/widget/v1/chats/start?v=2', body);
  }
  /** Окно «Написать» открыто: номер ищется заранее (WhatsApp, Telegram личный), ошибки не показываем. */
  prepare(channelId: number, phone: string) {
    return this.call<{ queued: boolean }>('POST', '/widget/v1/chats/prepare', { channelId, phone }).catch(() => ({ queued: false }));
  }
  startStatus(ticket: string) {
    return this.call<{ status: 'pending' } | { status: 'done'; chatId: number; messageId: number } | { status: 'error'; error: string }>('GET', `/widget/v1/chats/start/${encodeURIComponent(ticket)}`);
  }
  /** Ждёт результат «Написать первым» по талону: опрос раз в 700 мс, не дольше waitMs (по умолчанию 30 с). */
  async awaitStart(ticket: string, waitMs = 30_000, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<{ chatId: number; messageId: number }> {
    const until = Date.now() + waitMs;
    for (;;) {
      const s = await this.startStatus(ticket);
      if (s.status === 'done') return { chatId: s.chatId, messageId: s.messageId };
      if (s.status === 'error') throw new Error(s.error);
      if (Date.now() >= until) throw new Error('Сообщение принято, но подтверждение отправки не пришло за 30 с — проверьте переписку в чате сделки');
      await sleep(700);
    }
  }
  whatsappQr(id: number) {
    return this.call<WaQrView>('GET', `/widget/v1/channels/${id}/qr`);
  }
  restartChannel(id: number) {
    return this.call<{ restarted: boolean }>('POST', `/widget/v1/channels/${id}/restart`);
  }
  deleteChannel(id: number) {
    return this.call<{ deleted: boolean }>('DELETE', `/widget/v1/channels/${id}`);
  }
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);

/** Стили виджета: плоские карточки в духе amoCRM, все классы с префиксом rfm. */
const CSS = `
.rfm{font-size:14px;line-height:1.5;color:#2e3640;max-width:760px}
.rfm *{box-sizing:border-box}
.rfm-sec{font-size:12px;color:#8a96a3;margin:20px 0 8px;letter-spacing:.02em}
.rfm-banner{display:flex;align-items:center;gap:12px;border-radius:10px;padding:12px 14px;margin-bottom:4px}
.rfm-banner>svg{width:20px;height:20px;flex:none}
.rfm-banner b{display:block;font-weight:500}
.rfm-banner small{font-size:13px}
.rfm-ok-bg{background:#eaf6ec;color:#256b34}
.rfm-warn-bg{background:#fff6e5;color:#8a5a00}
.rfm-err-bg{background:#fdecec;color:#a12b2b}
.rfm-card{display:flex;align-items:center;gap:12px;background:#fff;border:1px solid #e3e8ee;border-radius:10px;padding:12px 14px}
.rfm-list{display:flex;flex-direction:column;gap:8px}
.rfm-ico{width:36px;height:36px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex:none;font-size:12px;font-weight:600}
.rfm-ico svg{width:20px;height:20px}
.rfm-wa{background:#e6f6ea;color:#1f8f3a}
.rfm-tg{background:#e6f1fb;color:#1e6fb8}
.rfm-off{background:#f1f3f5;color:#9aa5b1}
.rfm-max{background:#ebe7fb;color:#5b3fd1}
.rfm-vk{background:#e4eefb;color:#0a5fd6}
.rfm-av{background:#e6f4ec;color:#0f8a4b}
.rfm-form input[type=text]{flex:1}
.rfm-form select{flex:1;min-width:220px;height:34px;padding:0 10px;border:1px solid #cfd7df;border-radius:6px;font:inherit}
.rfm-main{flex:1;min-width:0}
.rfm-main b{display:block;font-weight:500}
.rfm-sub{font-size:13px;color:#6b7785;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rfm-detail{font-size:12px;margin-top:2px}
.rfm-pill{font-size:12px;padding:3px 10px;border-radius:999px;white-space:nowrap}
.rfm-btn{font-size:13px;padding:6px 12px;border:1px solid #cfd7df;border-radius:6px;background:#fff;color:#2e3640;cursor:pointer;white-space:nowrap}
.rfm-btn:hover{background:#f5f7f9}
.rfm-btn-primary{background:#4c8bf5;border-color:#4c8bf5;color:#fff}
.rfm-btn-primary:hover{background:#3b7ae6}
.rfm-icon-btn{width:32px;height:32px;padding:0;display:flex;align-items:center;justify-content:center;color:#8a96a3}
.rfm-icon-btn svg{width:16px;height:16px}
.rfm-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px}
.rfm-tile{display:flex;flex-direction:column;align-items:flex-start;gap:6px;background:#fff;border:1px solid #e3e8ee;border-radius:10px;padding:14px;text-align:left;cursor:pointer;font:inherit;color:inherit}
.rfm-tile:hover{border-color:#4c8bf5}
.rfm-tile b{font-weight:500}
.rfm-tile small{font-size:12px;color:#6b7785}
.rfm-tile-off{background:#f7f8fa;cursor:default}
.rfm-tile-off:hover{border-color:#e3e8ee}
.rfm-tile-off b{color:#6b7785}
.rfm-qr{display:grid;grid-template-columns:minmax(0,1fr) 200px;gap:16px;align-items:center;background:#fff;border:1px solid #e3e8ee;border-radius:10px;padding:14px;margin-top:8px}
.rfm-qr ol{margin:6px 0 0;padding-left:18px;font-size:13px;color:#6b7785;line-height:1.8}
.rfm-qr-img{width:200px;height:200px;border-radius:8px;background:#f5f7f9;display:flex;align-items:center;justify-content:center;color:#8a96a3;font-size:13px;text-align:center;padding:8px}
.rfm-qr-img svg{width:100%;height:100%}
.rfm-form{display:flex;gap:8px;margin-top:8px;background:#fff;border:1px solid #e3e8ee;border-radius:10px;padding:12px 14px;align-items:center;flex-wrap:wrap}
.rfm-form input{flex:1;min-width:220px;height:34px;padding:0 10px;border:1px solid #cfd7df;border-radius:6px;font:inherit}
.rfm-hint{font-size:12px;color:#8a96a3;width:100%}
`;

const ICON = {
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h16v11H8l-4 4z"/></svg>',
  send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 3 3 10.5l7 2.5 2.5 7z"/><path d="m10 13 4-4"/></svg>',
  user: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 5-6 8-6s6.5 2 8 6"/></svg>',
  more: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 7h12M3 12h18M3 17h9"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>',
  plug: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4"/></svg>',
};

/** Каналы со входом по QR. */
export const QR_KINDS: ReadonlySet<string> = new Set(['whatsapp', 'telegram_user', 'max_phone']);

/** Короткая метка статуса и её цвет. */
export function statusPill(c: Pick<ChannelView, 'kind' | 'status'>): { text: string; cls: string } {
  if (c.status === 'connected') return { text: 'Подключён', cls: 'rfm-ok-bg' };
  if (c.status === 'starting') return { text: QR_KINDS.has(c.kind) ? 'Ждёт QR' : 'Подключается', cls: 'rfm-warn-bg' };
  if (c.status === 'no_phone') return { text: 'Нет связи', cls: 'rfm-warn-bg' };
  if (c.status === 'session_ended') return { text: 'Сессия завершена', cls: 'rfm-err-bg' };
  return { text: 'Ошибка', cls: 'rfm-err-bg' };
}

/** Класс заливки плитки выбора мессенджера по виду канала. */
export function optClass(kind: string): string {
  if (kind === 'whatsapp') return 'rfm-opt-wa';
  if (kind === 'telegram_bot' || kind === 'telegram_user') return 'rfm-opt-tg';
  if (kind === 'max' || kind === 'max_phone') return 'rfm-opt-max';
  if (kind === 'vk') return 'rfm-opt-vk';
  if (kind === 'avito') return 'rfm-opt-av';
  return '';
}

function channelIcon(kind: string): string {
  if (kind === 'whatsapp') return `<div class="rfm-ico rfm-wa">${ICON.chat}</div>`;
  if (kind === 'telegram_bot' || kind === 'telegram_user') return `<div class="rfm-ico rfm-tg">${ICON.send}</div>`;
  if (kind === 'max' || kind === 'max_phone') return '<div class="rfm-ico rfm-max">M</div>';
  if (kind === 'vk') return '<div class="rfm-ico rfm-vk">VK</div>';
  if (kind === 'avito') return '<div class="rfm-ico rfm-av">A</div>';
  return `<div class="rfm-ico rfm-off">${ICON.more}</div>`;
}

function channelCard(c: ChannelView): string {
  const pill = statusPill(c);
  const detailColor = c.status === 'error' || c.status === 'session_ended' ? '#a12b2b' : '#8a5a00';
  const detail = c.statusDetail && c.status !== 'connected' ? `<div class="rfm-detail" style="color:${detailColor}">${esc(c.statusDetail)}</div>` : '';
  const qrBtn = QR_KINDS.has(c.kind) && c.status !== 'connected' ? `<button type="button" class="rfm-btn" data-rfm="qr" data-id="${c.id}" data-kind="${esc(c.kind)}">Показать QR</button>` : '';
  return `<div class="rfm-card">
  ${channelIcon(c.kind)}
  <div class="rfm-main"><b>${esc(c.kindText)}</b><div class="rfm-sub">${esc(c.title)}</div>${detail}</div>
  <span class="rfm-pill ${pill.cls}">${esc(pill.text)}</span>
  ${qrBtn}
  <button type="button" class="rfm-btn rfm-icon-btn" data-rfm="delete" data-id="${c.id}" aria-label="Отключить канал" title="Отключить канал">${ICON.trash}</button>
</div>`;
}

function oauthBanner(o: StatusView['oauth']): string {
  if (!o?.configured) return '';
  if (o.connected)
    return `<div class="rfm-banner rfm-ok-bg">${ICON.user}<div><b>Доступ к amoCRM есть</b><small>Менеджеры могут написать клиенту первыми из карточки сделки.</small></div></div>`;
  return `<div class="rfm-banner rfm-warn-bg">${ICON.user}<div style="flex:1"><b>Нужна авторизация в amoCRM</b><small>Без неё не работает кнопка «Написать» в карточке сделки.</small></div><button type="button" class="rfm-btn rfm-btn-primary" data-rfm="oauth" data-url="${esc(o.url)}">Авторизовать</button></div>`;
}

function amojoBanner(a: StatusView['amojo']): string {
  if (!a.configured)
    return `<div class="rfm-banner rfm-warn-bg">${ICON.plug}<div><b>Канал чатов ещё не зарегистрирован в amoCRM</b><small>После регистрации техподдержкой amo здесь появится кнопка подключения.</small></div></div>`;
  if (a.connected)
    return `<div class="rfm-banner rfm-ok-bg">${ICON.plug}<div><b>amoCRM подключён</b><small>Канал чатов RFMessenger работает в этом аккаунте.</small></div></div>`;
  return `<div class="rfm-banner rfm-warn-bg">${ICON.plug}<div style="flex:1"><b>Канал чатов не подключён к аккаунту</b><small>Без этого сообщения не попадут в сделки.</small></div><button type="button" class="rfm-btn rfm-btn-primary" data-rfm="connect">Подключить к amoCRM</button></div>`;
}

/** Формы подключения каналов по ключам: одна форма на тип, открывается плиткой. Ключи после сохранения не показываются. */
export const KEY_FORMS: { kind: ChannelCreate['kind']; title: string; note: string; fields: { name: string; label: string; secret: boolean; placeholder?: string; optional?: boolean }[]; hint: string; done: string }[] = [
  {
    kind: 'telegram_bot',
    title: 'Telegram-бот',
    note: 'По токену',
    fields: [{ name: 'token', label: 'Токен Telegram-бота', secret: true, placeholder: '123456789:AA…' }],
    hint: 'Токен выдаёт @BotFather. После сохранения он не показывается.',
    done: 'Бот подключён',
  },
  {
    kind: 'max',
    title: 'MAX',
    note: 'Бот, по токену',
    fields: [{ name: 'token', label: 'Токен бота MAX', secret: true, placeholder: 'Токен из @MasterBot' }],
    hint: 'Токен выдаёт @MasterBot в MAX. После сохранения он не показывается.',
    done: 'Бот MAX подключён',
  },
  {
    kind: 'max_phone',
    title: 'MAX по номеру',
    note: 'Личный номер, через GREEN-API',
    fields: [
      { name: 'idInstance', label: 'idInstance', secret: false, placeholder: 'idInstance из console.green-api.com' },
      { name: 'apiTokenInstance', label: 'apiTokenInstance', secret: true, placeholder: 'apiTokenInstance' },
      { name: 'apiUrl', label: 'apiUrl (необязательно)', secret: false, placeholder: 'apiUrl из кабинета, по умолчанию https://api.green-api.com', optional: true },
    ],
    hint: 'Инстанс MAX создаётся в console.green-api.com. apiUrl нужен только если в кабинете он отличается от https://api.green-api.com. После сохранения ключ не показывается; если инстанс ещё не вошёл в MAX — появится QR-код.',
    done: 'MAX по номеру подключён',
  },
  {
    kind: 'vk',
    title: 'VK',
    note: 'Сообщения сообщества',
    fields: [
      { name: 'groupId', label: 'id сообщества', secret: false, placeholder: 'id сообщества, например 12345678' },
      { name: 'token', label: 'Ключ доступа сообщества', secret: true, placeholder: 'Ключ доступа сообщества' },
    ],
    hint: 'Ключ: Управление сообществом → Работа с API → Ключи доступа, с правами «Сообщения», «Фотографии», «Документы», «Управление сообществом». Там же включите Long Poll API и событие «Входящее сообщение».',
    done: 'Сообщество VK подключено',
  },
  {
    kind: 'avito',
    title: 'Авито',
    note: 'Мессенджер Авито',
    fields: [
      { name: 'userId', label: 'id профиля Авито', secret: false, placeholder: 'id профиля (число)' },
      { name: 'clientId', label: 'client_id', secret: false, placeholder: 'client_id' },
      { name: 'clientSecret', label: 'client_secret', secret: true, placeholder: 'client_secret' },
    ],
    hint: 'Ключи приложения — в кабинете разработчика Авито, у приложения должен быть доступ к Messenger API. После сохранения client_secret не показывается.',
    done: 'Авито подключён',
  },
];

function keyForm(f: (typeof KEY_FORMS)[number]): string {
  const inputs = f.fields
    .map((x) => `<input type="${x.secret ? 'password' : 'text'}" name="${x.name}" autocomplete="off" placeholder="${esc(x.placeholder ?? x.label)}"${x.optional ? '' : ' required'} aria-label="${esc(x.label)}">`)
    .join('\n  ');
  return `<form data-rfm="add-key" data-kind="${f.kind}" class="rfm-form" style="display:none">
  ${inputs}
  <button type="submit" class="rfm-btn rfm-btn-primary">Подключить</button>
  <div class="rfm-hint">${esc(f.hint)}</div>
</form>`;
}

export function renderHtml(s: StatusView, notice: { error?: string; info?: string } = {}): string {
  const banner = notice.error
    ? `<div class="rfm-banner rfm-err-bg" style="margin-bottom:8px"><div>${esc(notice.error)}</div></div>`
    : notice.info
      ? `<div class="rfm-banner rfm-ok-bg" style="margin-bottom:8px"><div>${esc(notice.info)}</div></div>`
      : '';
  const cards = s.channels.length
    ? `<div class="rfm-list">${s.channels.map(channelCard).join('')}</div>`
    : '<div class="rfm-card"><div class="rfm-main"><div class="rfm-sub">Каналов пока нет — добавьте первый ниже</div></div></div>';
  const tiles = `<div class="rfm-tiles">
  <button type="button" class="rfm-tile" data-rfm="add-wa"><div class="rfm-ico rfm-wa">${ICON.chat}</div><b>WhatsApp</b><small>По QR-коду</small></button>
  <button type="button" class="rfm-tile" data-rfm="add-tg"><div class="rfm-ico rfm-tg">${ICON.user}</div><b>Telegram личный</b><small>По QR-коду</small></button>
  ${KEY_FORMS.map((f) => `<button type="button" class="rfm-tile" data-rfm="show-form" data-kind="${f.kind}">${channelIcon(f.kind)}<b>${esc(f.title)}</b><small>${esc(f.note)}</small></button>`).join('\n  ')}
</div>`;
  return `<div class="rfm">
<style>${CSS}</style>
${banner}${amojoBanner(s.amojo)}${oauthBanner(s.oauth)}
<div class="rfm-sec">Диагностика</div>
<div class="rfm-card"><div class="rfm-main"><b>Состояние сервиса</b><div class="rfm-sub">Версия, каналы, очереди, последние сбои и попытки «Написать» — без номеров и текстов. Если что-то не работает, нажмите и перешлите текст разработчику.</div></div><button type="button" class="rfm-btn" data-rfm="diag">Показать</button></div>
<div data-rfm-diag></div>
<div class="rfm-sec">Шаблоны сообщений</div>
<div class="rfm-card"><div class="rfm-main"><b>Общие шаблоны</b><div class="rfm-sub">Доступны всем менеджерам в окне переписки по «/». Личные шаблоны каждый ведёт сам: ⋮ → «Мои шаблоны».</div></div><button type="button" class="rfm-btn" data-rfm="templates">Открыть</button></div>
<div class="rfm-sec">Каналы · ${s.channels.length}</div>
${cards}
<div data-rfm-qr></div>
<div class="rfm-sec">Добавить канал</div>
${tiles}
${KEY_FORMS.map(keyForm).join('\n')}
</div>`;
}

/** Карточка QR WhatsApp. */
export function renderQr(q: WaQrView, kind = 'whatsapp'): string {
  const tg = kind === 'telegram_user';
  if (tg && q.needPassword)
    return `<form class="rfm-form" data-rfm="tg-password"><b style="font-weight:500;width:100%">Пароль двухэтапной проверки Telegram</b><input type="password" name="password" autocomplete="off" required aria-label="Пароль Telegram"><button type="submit" class="rfm-btn rfm-btn-primary">Войти</button><div class="rfm-hint">${esc(q.statusDetail ?? '')}</div></form>`;
  const mx = kind === 'max_phone';
  const steps = tg
    ? '<ol><li>Откройте Telegram на телефоне</li><li>Настройки → Устройства</li><li>Подключить устройство</li><li>Наведите камеру на код</li></ol>'
    : mx
      ? '<ol><li>Откройте MAX на телефоне</li><li>Настройки → Устройства → Подключить устройство</li><li>Пароль для входа в MAX должен быть отключён</li><li>Наведите камеру на код</li></ol>'
      : '<ol><li>Откройте WhatsApp на телефоне</li><li>Настройки → Связанные устройства</li><li>Привязка устройства</li><li>Наведите камеру на код</li></ol>';
  const detail = q.statusDetail ? `<div class="rfm-detail" style="color:#6b7785">${esc(q.statusDetail)}</div>` : '';
  const img = q.svg ? q.svg : `<span>${esc(q.status === 'session_ended' ? 'Код устарел' : 'Получаем код…')}</span>`;
  return `<div class="rfm-qr"><div><b style="font-weight:500">Подключение ${tg ? 'Telegram' : mx ? 'MAX' : 'WhatsApp'}</b>${steps}${detail}<div class="rfm-hint" style="margin-top:6px">Код обновляется автоматически</div></div><div class="rfm-qr-img">${img}</div></div>`;
}

/** Страница настроек: загрузка статуса и обработка кнопок. */
export async function mountSettings(el: HTMLElement, api: MessengerApi, w: Window = window): Promise<void> {
  const draw = async (notice: { error?: string; info?: string } = {}) => {
    try {
      el.innerHTML = renderHtml(await api.status(), notice);
    } catch (err) {
      el.innerHTML = `<div class="rfm"><p style="color:#c0392b">${esc((err as Error).message)}</p></div>`;
    }
  };
  const run = async (fn: () => Promise<string>) => {
    try {
      await draw({ info: await fn() });
    } catch (err) {
      await draw({ error: (err as Error).message });
    }
  };
  let poll: ReturnType<typeof setInterval> | null = null;
  const stopPoll = () => {
    if (poll) clearInterval(poll);
    poll = null;
  };
  /** Показ QR WhatsApp: опрос раз в 3 с, до входа или 3 минут. */
  const showQr = (id: number, kind = 'whatsapp') => {
    stopPoll();
    const started = Date.now();
    const tick = async () => {
      const box = el.querySelector<HTMLElement>('[data-rfm-qr]');
      if (!box) return stopPoll();
      try {
        const q = await api.whatsappQr(id);
        if (q.status === 'connected') {
          stopPoll();
          return void draw({ info: `${kind === 'telegram_user' ? 'Telegram' : kind === 'max_phone' ? 'MAX' : 'WhatsApp'} подключён: ${q.title}` });
        }
        // Поле пароля не перерисовываем, пока менеджер его вводит.
        if (q.needPassword && (box.querySelector('form[data-rfm="tg-password"]') || Date.now() - Number(box.dataset.pwSent ?? 0) < 20_000)) return;
        box.innerHTML = renderQr(q, kind);
        box.dataset.id = String(id);
      } catch (err) {
        box.innerHTML = `<div class="rfm-banner rfm-err-bg" style="margin-top:8px"><div>${esc((err as Error).message)}</div></div>`;
      }
      if (Date.now() - started > 180_000) {
        stopPoll();
        box.innerHTML = '<div class="rfm-banner rfm-warn-bg" style="margin-top:8px"><div>Время на сканирование вышло. Нажмите «Показать QR» ещё раз.</div></div>';
      }
    };
    void tick();
    poll = setInterval(() => void tick(), 3000);
  };
  el.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-rfm]');
    if (!btn) return;
    if (btn.dataset.rfm === 'show-form') {
      el.querySelectorAll<HTMLFormElement>('form[data-rfm="add-key"]').forEach((f) => (f.style.display = f.dataset.kind === btn.dataset.kind ? 'flex' : 'none'));
      el.querySelector<HTMLInputElement>(`form[data-kind="${btn.dataset.kind}"] input`)?.focus();
    }
    if (btn.dataset.rfm === 'add-wa') {
      stopPoll();
      void (async () => {
        try {
          const { id } = await api.addWhatsApp();
          await draw();
          showQr(id);
        } catch (err) {
          await draw({ error: (err as Error).message });
        }
      })();
    }
    if (btn.dataset.rfm === 'add-tg') {
      stopPoll();
      void (async () => {
        try {
          const { id } = await api.addTelegramUser();
          await draw();
          showQr(id, 'telegram_user');
        } catch (err) {
          await draw({ error: (err as Error).message });
        }
      })();
    }
    if (btn.dataset.rfm === 'oauth') {
      const url = btn.dataset.url;
      if (!url) return;
      const popup = w.open(url, 'rfm_oauth', 'width=760,height=640');
      // После закрытия окна авторизации — обновить статус.
      const timer = setInterval(() => {
        if (!popup || popup.closed) {
          clearInterval(timer);
          void draw();
        }
      }, 1000);
    }
    if (btn.dataset.rfm === 'qr') {
      const id = Number(btn.dataset.id);
      const kind = btn.dataset.kind ?? 'whatsapp';
      void (async () => {
        try {
          await api.restartChannel(id);
          showQr(id, kind);
        } catch (err) {
          await draw({ error: (err as Error).message });
        }
      })();
    }
    if (btn.dataset.rfm === 'templates') {
      w.dispatchEvent(new CustomEvent('rfm:templates', { detail: { shared: true } }));
      return;
    }
    if (btn.dataset.rfm === 'diag') {
      const box = el.querySelector<HTMLElement>('[data-rfm-diag]');
      if (!box) return;
      box.innerHTML = '<div class="rfm-sub" style="margin:8px 0">Собираем…</div>';
      void api.diag().then(
        (d) => {
          const bad = d.channels.filter((c) => c.status !== 'connected').length + d.queues.filter((q) => q.oldestWaitingSec >= 30 || q.failed > 0).length;
          box.innerHTML = `<div class="rfm-banner ${bad ? 'rfm-warn-bg' : 'rfm-ok-bg'}" style="margin:8px 0"><div>${bad ? `Есть на что посмотреть: ${bad}` : 'Каналы подключены, очереди пустые'}. Последних сбоев: ${d.recent.length}</div></div>
<textarea readonly class="rfm-diag-text" style="width:100%;min-height:220px;font:12px/1.4 monospace;border:1px solid #cfd7df;border-radius:6px;padding:8px">${esc(diagText(d))}</textarea>
<button type="button" class="rfm-btn" data-rfm="diag-copy" style="margin-top:6px">Скопировать</button>`;
        },
        (err: Error) => void (box.innerHTML = `<div class="rfm-banner rfm-err-bg" style="margin:8px 0"><div>${esc(err.message)}</div></div>`),
      );
      return;
    }
    if (btn.dataset.rfm === 'diag-copy') {
      const ta = el.querySelector<HTMLTextAreaElement>('.rfm-diag-text');
      if (!ta) return;
      ta.select();
      void (w.navigator?.clipboard?.writeText(ta.value) ?? Promise.reject(new Error('нет буфера'))).then(
        () => void (btn.textContent = 'Скопировано'),
        () => void (btn.textContent = 'Выделено — нажмите Ctrl+C'),
      );
      return;
    }
    if (btn.dataset.rfm === 'connect') {
      const id = amojoAccountId(w);
      if (!id) return void draw({ error: 'Не удалось определить amojo_id аккаунта' });
      void run(async () => (await api.connectAmojo(id), 'Канал чатов подключён'));
    }
    if (btn.dataset.rfm === 'delete') {
      const id = Number(btn.dataset.id);
      if (!w.confirm('Отключить канал? Новые сообщения из него перестанут приходить в amoCRM.')) return;
      stopPoll();
      void run(async () => (await api.deleteChannel(id), 'Канал отключён'));
    }
  });
  el.addEventListener('submit', (e) => {
    const pwForm = (e.target as HTMLElement).closest<HTMLFormElement>('form[data-rfm="tg-password"]');
    if (pwForm) {
      e.preventDefault();
      const input = pwForm.elements.namedItem('password') as HTMLInputElement;
      const password = input.value;
      input.value = '';
      const id = Number(el.querySelector<HTMLElement>('[data-rfm-qr]')?.dataset.id);
      void api.telegramPassword(id, password).then(
        () => {
          const box = el.querySelector<HTMLElement>('[data-rfm-qr]');
          if (box) {
            box.dataset.pwSent = String(Date.now());
            box.innerHTML = '<div class="rfm-banner rfm-ok-bg" style="margin-top:8px"><div>Пароль отправлен, входим…</div></div>';
          }
        },
        (err: Error) => void draw({ error: err.message }),
      );
      return;
    }
    const form = (e.target as HTMLElement).closest<HTMLFormElement>('form[data-rfm="add-key"]');
    if (!form) return;
    e.preventDefault();
    const def = KEY_FORMS.find((f) => f.kind === form.dataset.kind);
    if (!def) return;
    const body: Record<string, string> = { kind: def.kind };
    for (const f of def.fields) {
      const input = form.elements.namedItem(f.name) as HTMLInputElement;
      const value = input.value.trim();
      // Ключи не остаются в поле после отправки.
      if (f.secret) input.value = '';
      if (f.optional && !value) continue;
      body[f.name] = value;
    }
    if (def.kind === 'max_phone') {
      stopPoll();
      void (async () => {
        try {
          const { id, status } = await api.addChannel(body as unknown as ChannelCreate);
          await draw(status === 'connected' ? { info: def.done } : {});
          if (status !== 'connected') showQr(id, 'max_phone');
        } catch (err) {
          await draw({ error: (err as Error).message });
        }
      })();
      return;
    }
    void run(async () => (await api.addChannel(body as unknown as ChannelCreate), def.done));
  });
  await draw();
}

// ---------- Карточка сделки и контакта: «Написать первым» ----------

const CARD_CSS = `
.rfm-caption{background:#fff!important;padding:9px 34px 9px 12px!important;position:relative;display:flex!important;align-items:center;gap:8px;margin:0!important;width:100%!important;box-sizing:border-box!important;border-bottom:1px solid #e1e5e9;min-height:0!important;height:auto!important;line-height:0;text-align:left}
.rfm-caption img.card-widgets__widget__caption__logo{height:20px!important;width:auto!important;max-width:150px!important;margin:0!important;object-fit:contain}
.rfm-caption img.card-widgets__widget__caption__logo_min{display:none!important}
.rfm-caption::after{content:'Rf Messenger';font:600 13px/1.2 'Open Sans','PT Sans',Arial,sans-serif;color:#28313d;white-space:nowrap}
.rfm-caption .card-widgets__widget__caption__arrow{position:absolute!important;right:12px;top:50%;margin:0!important;transform:translateY(-50%);width:12px!important;height:12px!important;background:none!important}
.rfm-caption .card-widgets__widget__caption__arrow::after{content:'';display:block;width:7px;height:7px;margin:0 0 0 1px;border-right:2px solid #8a949f;border-bottom:2px solid #8a949f;transform:rotate(45deg) translate(-2px,-2px)}
.rfm-caption .widgets__widget__caption__arrow_top::after{transform:rotate(-135deg) translate(-2px,-2px)}
.rfm-card-panel{padding:10px 12px;width:100%;box-sizing:border-box;background:#fff}
.rfm-first{width:100%;display:flex;align-items:center;justify-content:center;gap:6px;height:34px;border:1px solid #4c8bf5;border-radius:6px;background:#fff;color:#2f6fd6;font:inherit;font-size:13px;cursor:pointer}
.rfm-first:hover{background:#f2f7ff}
.rfm-first-primary{background:#25c25a;border-color:#25c25a;color:#fff}
.rfm-first-primary:hover{background:#1fa94d}
.rfm-first svg{width:16px;height:16px}
.rfm-overlay{position:fixed;inset:0;background:rgba(32,42,54,.45);z-index:10000;display:flex;align-items:center;justify-content:center;font-size:14px;line-height:1.5;color:#2e3640}
.rfm-modal{background:#fff;border-radius:10px;width:min(520px,calc(100vw - 32px));padding:18px 20px;display:flex;flex-direction:column;gap:12px;max-height:calc(100vh - 32px);overflow:auto}
.rfm-modal *{box-sizing:border-box}
.rfm-modal h3{margin:0;font-size:16px;font-weight:500}
.rfm-lbl{font-size:12px;color:#6b7785;margin-bottom:4px}
.rfm-opts{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px}
.rfm-opt{display:flex;align-items:center;gap:8px;border:1px solid #cfd7df;border-radius:8px;padding:8px 10px;cursor:pointer;font:inherit;font-size:13px;background:#fff;text-align:left;color:inherit}
.rfm-opt[aria-pressed=true]{border:2px solid #4c8bf5;padding:7px 9px}
.rfm-opt[disabled]{opacity:.55;cursor:default}
.rfm-opt .rfm-ico{width:28px;height:28px}
.rfm-opt .rfm-ico svg{width:16px;height:16px}
/* Цвет мессенджера заливает всю плитку, значок на этом фоне — белый кружок с цветом канала. */
.rfm-opt.rfm-opt-wa{background:#e6f6ea;border-color:#bfe6cb}
.rfm-opt.rfm-opt-tg{background:#e6f1fb;border-color:#bfd8f3}
.rfm-opt.rfm-opt-max{background:#ebe7fb;border-color:#d1c8f5}
.rfm-opt.rfm-opt-vk{background:#e4eefb;border-color:#bcd3f5}
.rfm-opt.rfm-opt-av{background:#e6f4ec;border-color:#bfe3cf}
.rfm-opt[class*=rfm-opt-] .rfm-ico{background:#fff}
.rfm-opt[aria-pressed=true]{border-color:#4c8bf5;box-shadow:0 0 0 1px #4c8bf5 inset}
.rfm-opt[disabled]{background:#fff;border-color:#cfd7df}
.rfm-modal select,.rfm-modal textarea{width:100%;border:1px solid #cfd7df;border-radius:6px;font:inherit;padding:7px 10px}
.rfm-modal textarea{min-height:90px;resize:vertical}
.rfm-actions{display:flex;justify-content:flex-end;gap:10px;margin-top:4px}
/* Кнопки окна «Написать»: заметные, в цвете; !important — стили amo сбрасывают оформление кнопок. */
.rfm-actions .rfm-btn{height:38px!important;min-width:120px!important;padding:0 20px!important;border-radius:8px!important;font-size:14px!important;font-weight:600!important;line-height:36px!important;border:1px solid transparent!important;cursor:pointer!important;box-shadow:0 1px 2px rgba(0,0,0,.08)!important}
.rfm-actions .rfm-btn:not(.rfm-btn-primary){background:#f1f3f5!important;border-color:#cfd7df!important;color:#2e3640!important}
.rfm-actions .rfm-btn:not(.rfm-btn-primary):hover{background:#e4e8ec!important}
.rfm-actions .rfm-btn-primary{background:#1f8f3a!important;border-color:#1f8f3a!important;color:#fff!important}
.rfm-actions .rfm-btn-primary:hover{background:#19782f!important}
.rfm-actions .rfm-btn[disabled]{opacity:.7!important;cursor:default!important}
.rfm-err{background:#fdecec;color:#a12b2b;border-radius:8px;padding:8px 10px;font-size:13px}
.rfm-note{font-size:12px;color:#8a96a3}
`;

/** Где открыт виджет и id карточки (сделка или контакт). null — не карточка. */
export function cardContext(self: AmoWidgetSelf, w: Window = window): { leadId?: number; contactId?: number } | null {
  const area = self.system?.().area ?? '';
  const data = (w as unknown as { AMOCRM?: { data?: { current_card?: { id?: unknown } } }; APP?: { data?: { current_card?: { id?: unknown } } } });
  const id = Number(data.APP?.data?.current_card?.id ?? data.AMOCRM?.data?.current_card?.id ?? 0);
  if (!Number.isInteger(id) || id <= 0) return null;
  if (area === 'lcard') return { leadId: id };
  if (area === 'ccard') return { contactId: id };
  return null;
}

export function renderCardPanel(): string {
  // Одна кнопка (решение заказчика 27.11): открывает переписку, если она есть, иначе — окно нового сообщения.
  return `<div class="rfm-card-panel"><style>${CARD_CSS}</style><button type="button" class="rfm-first rfm-first-primary" data-rfm="chat">${ICON.send}Написать</button></div>`;
}

/**
 * Окно «Написать». WhatsApp и Telegram личный — по номеру из контакта;
 * VK и MAX — только тем, кто уже писал сообществу или боту (выбор из чатов канала); Авито — нет.
 */
export function renderComposer(v: ComposeView, sel: { channelId?: number; contactId?: number; phone?: string; chatId?: number }, error?: string): string {
  const channels = v.channels
    .map((c) => {
      const icon = c.kind === 'whatsapp' ? `<div class="rfm-ico rfm-wa">${ICON.chat}</div>` : c.kind === 'telegram_user' ? `<div class="rfm-ico rfm-tg">${ICON.user}</div>` : channelIcon(c.kind);
      const sub = c.connected ? esc(c.title) : 'Не подключён';
      return `<button type="button" class="rfm-opt ${optClass(c.kind)}" data-rfm="pick-channel" data-id="${c.id}" aria-pressed="${c.id === sel.channelId}"${c.connected ? '' : ' disabled'}>${icon}<span><b style="font-weight:500">${esc(c.kindText)}</b><br><small>${sub}</small></span></button>`;
    })
    .join('');
  const current = v.channels.find((c) => c.id === sel.channelId);
  const phones = v.contacts.flatMap((c) => c.phones.map((p) => ({ contactId: c.id, name: c.name, phone: p })));
  const phoneOpts = phones
    .map((p) => `<option value="${p.contactId}|${esc(p.phone)}"${p.contactId === sel.contactId && p.phone === sel.phone ? ' selected' : ''}>${esc(p.phone)} — ${esc(p.name)}</option>`)
    .join('');
  const chats = current?.chats ?? [];
  const chatOpts = chats.map((c) => `<option value="${c.id}"${c.id === sel.chatId ? ' selected' : ''}>${esc(c.title)}</option>`).join('');
  const target = current?.byChat
    ? `<div><div class="rfm-lbl">Клиент — из тех, кто уже писал в ${esc(current.kindText)}</div>${chats.length ? `<select name="chat"><option value="">— выберите чат —</option>${chatOpts}</select>` : `<div class="rfm-note">В ${esc(current.kindText)} ещё никто не писал. Написать первым здесь нельзя — клиент должен сам начать диалог.</div>`}</div>`
    : `<div><div class="rfm-lbl">Номер клиента — из контакта</div>${phones.length ? `<select name="phone">${phoneOpts}</select>` : '<div class="rfm-note">У контакта нет телефона — добавьте его в карточку.</div>'}</div>`;
  const err = error ?? v.error;
  return `<div class="rfm-modal" role="dialog" aria-modal="true" aria-label="Написать">
<h3>Написать</h3>
${err ? `<div class="rfm-err">${esc(err)}</div>` : ''}
<div><div class="rfm-lbl">Мессенджер</div>${channels ? `<div class="rfm-opts">${channels}</div>` : '<div class="rfm-note">Нет каналов для отправки — администратору нужно подключить WhatsApp, Telegram личный, VK или MAX в настройках виджета.</div>'}</div>
${target}
<div><div class="rfm-lbl">Первое сообщение</div><textarea name="text" maxlength="4000" placeholder="Добрый день! Это РФ-Двери…"></textarea></div>
<div class="rfm-actions"><button type="button" class="rfm-btn" data-rfm="cancel">Отмена</button><button type="button" class="rfm-btn rfm-btn-primary" data-rfm="send">Отправить</button></div>
<div class="rfm-note">Дальше переписка идёт в чате сделки amoCRM.</div>
</div>`;
}

/** Открывает окно поверх amoCRM и отправляет первое сообщение. */
export async function openComposer(api: MessengerApi, ctx: { leadId?: number; contactId?: number }, doc: Document = document, onDone?: (r: { chatId: number; messageId: number }) => void): Promise<void> {
  const overlay = doc.createElement('div');
  overlay.className = 'rfm-overlay';
  overlay.innerHTML = `<style>${CSS}${CARD_CSS}</style><div class="rfm-modal"><div class="rfm-note">Загрузка…</div></div>`;
  doc.body.appendChild(overlay);
  const close = () => overlay.remove();
  let view: ComposeView;
  try {
    view = await api.compose(ctx);
  } catch (err) {
    view = { channels: [], contacts: [], error: (err as Error).message };
  }
  const firstPhone = view.contacts.find((c) => c.phones.length);
  const firstChannel = view.channels.find((c) => c.connected);
  const sel: { channelId?: number; contactId?: number; phone?: string; chatId?: number } = {
    ...(firstChannel ? { channelId: firstChannel.id } : {}),
    ...(firstPhone ? { contactId: firstPhone.id, phone: firstPhone.phones[0] } : {}),
  };
  let text = '';
  let busy = false;
  const draw = (error?: string) => {
    overlay.innerHTML = `<style>${CSS}${CARD_CSS}</style>${renderComposer(view, sel, error)}`;
    const ta = overlay.querySelector<HTMLTextAreaElement>('textarea[name=text]');
    if (ta) ta.value = text;
    prepare();
  };
  // Номер ищется в мессенджере, пока менеджер печатает: «Отправить» потом занимает 1–2 с. Один раз на канал и номер.
  const prepared = new Set<string>();
  const prepare = () => {
    const ch = view.channels.find((c) => c.id === sel.channelId);
    if (!ch || ch.byChat || !sel.phone || ch.kind === 'max_phone') return;
    const key = `${ch.id}:${sel.phone}`;
    if (prepared.has(key)) return;
    prepared.add(key);
    void api.prepare(ch.id, sel.phone);
  };
  draw();
  overlay.addEventListener('input', (e) => {
    const t = e.target as HTMLElement;
    if (t instanceof HTMLTextAreaElement) text = t.value;
  });
  overlay.addEventListener('change', (e) => {
    const t = e.target as HTMLElement;
    if (t instanceof HTMLSelectElement && t.name === 'phone') {
      const [cid, ...rest] = t.value.split('|');
      sel.contactId = Number(cid);
      sel.phone = rest.join('|');
    }
    if (t instanceof HTMLSelectElement && t.name === 'chat') sel.chatId = Number(t.value) || undefined;
  });
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) return close();
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-rfm]');
    if (!btn) return;
    if (btn.dataset.rfm === 'cancel') return close();
    if (btn.dataset.rfm === 'pick-channel') {
      sel.channelId = Number(btn.dataset.id);
      sel.chatId = undefined;
      return draw();
    }
    if (btn.dataset.rfm === 'send' && !busy) {
      if (!sel.channelId) return draw('Выберите мессенджер');
      const byChat = Boolean(view.channels.find((c) => c.id === sel.channelId)?.byChat);
      if (byChat && !sel.chatId) return draw('Выберите клиента из списка');
      if (!byChat && (!sel.contactId || !sel.phone)) return draw('Нет номера клиента');
      if (!text.trim()) return draw('Введите текст первого сообщения');
      // Контакт карточки нужен и для чатов VK/MAX: чат amo привязывается к нему.
      const contactId = sel.contactId ?? view.contacts[0]?.id;
      if (!contactId) return draw('В карточке нет контакта — добавьте его');
      busy = true;
      btn.setAttribute('disabled', '');
      const started = Date.now();
      btn.textContent = 'Отправляем…';
      // Счётчик секунд на кнопке вместо предупреждений: как в мессенджере, просто видно, что идёт отправка.
      const tick = setInterval(() => {
        const sec = Math.round((Date.now() - started) / 1000);
        if (sec >= 3) btn.textContent = `Отправляем… ${sec} с`;
      }, 1000);
      void api
        .startChat({ channelId: sel.channelId, contactId, ...(byChat ? { chatId: sel.chatId } : { phone: sel.phone }), text: text.trim() })
        .then((r) => api.awaitStart(r.ticket))
        .finally(() => clearInterval(tick))
        .then(
        (r) => {
          // Отправлено — сразу в переписку, без лишнего окна.
          close();
          if (onDone) onDone(r);
          else {
            const done = doc.createElement('div');
            done.className = 'rfm-overlay';
            done.innerHTML = `<style>${CSS}${CARD_CSS}</style><div class="rfm-modal"><h3>Отправлено</h3><div>Переписка — в чате сделки.</div><div class="rfm-actions"><button type="button" class="rfm-btn rfm-btn-primary" data-rfm="cancel">Готово</button></div></div>`;
            done.addEventListener('click', (e) => void ((e.target === done || (e.target as HTMLElement).closest('[data-rfm="cancel"]')) && done.remove()));
            doc.body.appendChild(done);
          }
        },
        (err: Error) => {
          busy = false;
          draw(err.message);
        },
      );
    }
  });
}

type Callbacks = Record<string, (...args: unknown[]) => unknown>;

/** Селекторы штатной кнопки «Сохранить» и кнопки «Редактировать» в окне настроек amoCRM. */
export const SAVE_BUTTON_SELECTORS = ['.js-widget-save', '.widget_settings_block__controls button', '.widget_settings_block__controls input[type=submit]', '.widget_settings_block__controls .button-input'];
export const EDIT_BUTTON_SELECTORS = ['.js-widget-edit', '.widget-settings__edit-button', '.js-integration-edit', '[data-action="edit"]'];

const visible = (el: HTMLElement) => !(el.hidden || el.style.display === 'none');

function findEditButton(root: ParentNode): HTMLElement | null {
  for (const sel of EDIT_BUTTON_SELECTORS) {
    const el = root.querySelector<HTMLElement>(sel);
    if (el) return el;
  }
  // Запасной вариант — по надписи.
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('button, a.button-input, .button-input'))) {
    if (/^\s*Редактировать\s*$/i.test(el.textContent ?? '')) return el;
  }
  return null;
}

/**
 * Переносит штатную кнопку «Сохранить» amoCRM в правый верхний угол окна настроек: под «Редактировать»
 * (тот же правый край и ширина, отступ 8 px), а если её нет — на её место. Сам элемент не подменяется:
 * обработчики amo, активное/неактивное состояние и отправка формы работают как раньше.
 * Возвращает false, если кнопка не найдена (тогда ничего не трогаем).
 */
export function placeSaveButton(block: HTMLElement, doc: Document = document): boolean {
  const root = block.closest<HTMLElement>('.modal-body, .modal, .widget-settings, .widget_settings_block__wrap') ?? doc.body;
  if (root.querySelector('.rfm-save-holder')) return true;
  let save: HTMLElement | null = null;
  for (const sel of SAVE_BUTTON_SELECTORS) {
    save = root.querySelector<HTMLElement>(sel);
    if (save) break;
  }
  if (!save) return false;
  const controls = save.closest<HTMLElement>('.widget_settings_block__controls') ?? (save.parentElement === block ? null : save.parentElement);
  const form = save.closest('form');
  const holder = doc.createElement('div');
  holder.className = 'rfm-save-holder';
  holder.style.cssText = 'display:flex;justify-content:flex-end;box-sizing:border-box';

  const edit = findEditButton(root);
  if (edit && edit.parentElement) {
    const cs = doc.defaultView?.getComputedStyle(edit);
    const width = edit.offsetWidth || edit.getBoundingClientRect().width;
    if (cs && (cs.position === 'absolute' || cs.position === 'fixed')) {
      // Кнопка «Редактировать» позиционирована абсолютно — встаём под неё по тем же координатам.
      edit.insertAdjacentElement('afterend', holder);
      holder.style.position = cs.position;
      holder.style.right = cs.right;
      holder.style.top = `${edit.offsetTop + edit.offsetHeight + 8}px`;
    } else {
      // Обычный поток: колонка «Редактировать» + «Сохранить» на месте кнопки «Редактировать».
      const col = doc.createElement('div');
      col.className = 'rfm-save-col';
      col.style.cssText = `display:inline-flex;flex-direction:column;align-items:stretch;vertical-align:top;margin-left:auto;${cs?.float && cs.float !== 'none' ? `float:${cs.float};` : ''}`;
      edit.insertAdjacentElement('beforebegin', col);
      col.append(edit, holder);
      holder.style.marginTop = '8px';
    }
    if (width) holder.style.width = `${width}px`;
  } else {
    // «Редактировать» нет (открыл не владелец интеграции): правый верхний угол окна.
    const anchor = root.querySelector<HTMLElement>('.widget-settings__desc-space, .modal-body__inner, .widget_settings_block__descr') ?? root;
    if (doc.defaultView && doc.defaultView.getComputedStyle(anchor).position === 'static') anchor.style.position = 'relative';
    anchor.insertAdjacentElement('afterbegin', holder);
    holder.style.position = 'absolute';
    holder.style.top = '16px';
    holder.style.right = '24px';
  }
  // Кнопка типа submit должна остаться привязанной к своей форме и вне её.
  if (form && !holder.closest('form')) {
    if (!form.id) form.id = 'rfm-settings-form';
    save.setAttribute('form', form.id);
  }
  holder.appendChild(save);
  save.style.width = '100%';
  save.style.boxSizing = 'border-box';
  save.style.margin = '0';
  // Освободившуюся строку убираем, чтобы описание и баннеры поднялись.
  if (controls && controls !== block && !Array.from(controls.children).some((c) => visible(c as HTMLElement))) controls.style.display = 'none';
  return true;
}

/** Код раздела левого меню (manifest.json → left_menu). */
export const INBOX_MENU_CODE = 'rfm_inbox';
/** Открыта ли страница раздела: по area из amo или по адресу вида /widget_page/<code> и подобным. */
export function isInboxPage(area: string, pathname: string): boolean {
  if (area === INBOX_MENU_CODE || area === `${INBOX_MENU_CODE}_page` || area === 'left_menu' || area.startsWith(`${INBOX_MENU_CODE}`)) return true;
  return new RegExp(`/(widget_page|widgets?|page)/${INBOX_MENU_CODE}(/|$)`).test(pathname) || pathname.includes(`/${INBOX_MENU_CODE}/`);
}
export const INBOX_CSS_HOST = 'rfm-inbox-host';

/** Контейнер страницы раздела: рабочая область amo, иначе своя на всю ширину. */
export function inboxHost(doc: Document, widgetCode: string): HTMLElement {
  const existing = doc.getElementById(INBOX_CSS_HOST);
  if (existing) return existing;
  const host = doc.createElement('div');
  host.id = INBOX_CSS_HOST;
  host.className = 'rfm-inbox-host';
  const area = doc.getElementById(`work-area-${widgetCode}`) ?? doc.querySelector<HTMLElement>('#work-area-' + INBOX_MENU_CODE) ?? doc.querySelector<HTMLElement>('.work-area, #work_area, .content__top ~ .list, #page_holder .content') ?? null;
  if (area) {
    area.innerHTML = '';
    area.appendChild(host);
    host.style.cssText = 'height:calc(100vh - 60px);min-height:480px';
  } else {
    doc.body.appendChild(host);
    // По ширине экрана: от правого края левого меню amo до края окна, без минимальной ширины (иначе чат уезжал за экран).
    // Поверх боковых панелей amo (z-index их панелей ниже 900), но ниже модальных окон amo.
    host.style.cssText = 'position:fixed;top:0;right:0;bottom:0;z-index:900;background:#fff;overflow:hidden';
    const fit = () => {
      const left = navWidth(doc);
      host.style.left = `${left}px`;
      host.style.width = `calc(100vw - ${left}px)`;
    };
    fit();
    doc.defaultView?.addEventListener('resize', fit);
    (host as HTMLElement & { __rfmFit?: () => void }).__rfmFit = fit;
  }
  return host;
}

/** Ширина левого меню amoCRM: правый край его блока, по умолчанию 60 px. */
export function navWidth(doc: Document): number {
  for (const sel of ['#nav', '.nav', 'ul.nav__menu', '.nav__menu']) {
    const el = doc.querySelector<HTMLElement>(sel);
    const r = el?.getBoundingClientRect();
    if (r && r.width > 0 && r.width < 400) return Math.round(r.right);
  }
  return 60;
}

/** Селекторы левого меню amoCRM. */
export const NAV_SELECTORS = ['ul.nav__menu', '.nav__menu', '#nav_menu ul', 'nav ul'];
/** Значок пункта: облачко переписки с дверью внутри, контур как у системных иконок amo, цвет — currentColor. */
export const MENU_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4.5h16a1.5 1.5 0 0 1 1.5 1.5v10a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 3.5v-3.5H4A1.5 1.5 0 0 1 2.5 16V6A1.5 1.5 0 0 1 4 4.5z"/><path d="M9.5 15V8a.8.8 0 0 1 .8-.8h3.4a.8.8 0 0 1 .8.8v7"/><circle cx="13" cy="11.3" r=".55" fill="currentColor" stroke="none"/></svg>';
const MENU_ITEM_SELECTED = 'nav__menu__item-selected';
/** data-entity нашего пункта: обязателен для роутера amo, не совпадает ни с одним системным кодом. */
export const MENU_ENTITY = 'rfm-messenger';

/**
 * Пункт «Rf Messenger» в левом меню для частной интеграции (документация amoCRM: пункт через manifest доступен только
 * публичным интеграциям с техническим аккаунтом). Разметка — как у системных пунктов (div.nav__menu__item →
 * a.nav__menu__item__link → div.nav__menu__item__icon + div.nav__menu__item__title) с собственным data-entity
 * (роутер amo читает его у каждого пункта); клик ловится на фазе захвата и не доходит до обработчика меню amo. Встаёт сразу после «Сделки»
 * (div[data-entity="leads"]). Повторный вызов ничего не дублирует, а ушедший с места пункт возвращает после «Сделок».
 */
export function injectMenuItem(doc: Document, onOpen: () => void): HTMLElement | null {
  let nav: HTMLElement | null = null;
  for (const sel of NAV_SELECTORS) {
    nav = doc.querySelector<HTMLElement>(sel);
    if (nav) break;
  }
  if (!nav) return null;
  const leads = nav.querySelector<HTMLElement>('[data-entity="leads"]');
  let item = nav.querySelector<HTMLElement>('.rfm-nav-item');
  if (!item) {
    item = doc.createElement('div');
    item.className = 'nav__menu__item rfm-nav-item';
    // Роутер amo при смене раздела читает data-entity у каждого пункта меню и зовёт split: без атрибута — TypeError
    // и переход обрывается (регресс 01.12). Значение своё, не из системных кодов, чтобы amo не открывал по нему раздел.
    item.setAttribute('data-entity', MENU_ENTITY);
    item.innerHTML = `<a class="nav__menu__item__link rfm-nav-link" href="javascript:void(0)" title="Rf Messenger"><div class="nav__menu__item__icon rfm-nav-icon">${MENU_ICON}<span class="nav__notifications__counter rfm-menu-badge" style="display:none"></span></div><div class="nav__menu__item__title">Rf Messenger</div></a>`;
    const icon = item.querySelector<HTMLElement>('.rfm-nav-icon');
    if (icon) icon.style.cssText = 'display:flex;align-items:center;justify-content:center';
    item.addEventListener(
      'click',
      (e) => {
        e.preventDefault();
        e.stopImmediatePropagation();
        onOpen();
      },
      true,
    );
  }
  // На месте — сразу после «Сделки»; нет «Сделок» — вторым пунктом; пустое меню — в конец.
  const wanted = leads && leads.parentElement === nav ? leads.nextElementSibling : nav.children[1] ?? null;
  if (item.parentElement !== nav || (wanted !== item && leads)) {
    if (leads && leads.parentElement === nav) leads.after(item);
    else if (nav.children[1] && nav.children[1] !== item) nav.children[1].before(item);
    else nav.appendChild(item);
  }
  return item;
}

/** Подсветка пункта как выбранного раздела (класс amo), снимается при закрытии раздела. */
export function setMenuSelected(doc: Document, selected: boolean): void {
  const item = doc.querySelector<HTMLElement>('.rfm-nav-item');
  if (!item) return;
  if (selected) {
    // Один выбранный пункт: снимаем подсветку с системных, запомнив, чтобы вернуть при закрытии.
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>(`.${MENU_ITEM_SELECTED}:not(.rfm-nav-item)`))) {
      el.classList.remove(MENU_ITEM_SELECTED);
      el.dataset.rfmWasSelected = '1';
    }
    item.classList.add(MENU_ITEM_SELECTED);
  } else {
    item.classList.remove(MENU_ITEM_SELECTED);
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>('[data-rfm-was-selected]'))) {
      el.classList.add(MENU_ITEM_SELECTED);
      delete el.dataset.rfmWasSelected;
    }
  }
}

/**
 * Следит за меню: amo перерисовывает его при переходах, пункт может пропасть или уйти в конец — возвращаем на место.
 * Без таймера: MutationObserver на списке меню; если списка ещё нет — наблюдаем за body до его появления.
 */
export function watchMenu(doc: Document, ensure: () => void): () => void {
  if (typeof MutationObserver === 'undefined') return () => undefined;
  let target: Node | null = null;
  for (const sel of NAV_SELECTORS) {
    target = doc.querySelector(sel);
    if (target) break;
  }
  const observer = new MutationObserver(() => {
    if (busy) return;
    busy = true;
    try {
      ensure();
    } finally {
      busy = false;
    }
  });
  let busy = false;
  observer.observe(target ?? doc.body, { childList: true, subtree: !target });
  return () => observer.disconnect();
}

/** Раздел поверх рабочей области amoCRM с кнопкой закрытия (для пункта, добавленного виджетом). */
export function inboxOverlay(doc: Document, widgetCode: string, onClose: () => void): HTMLElement {
  const host = inboxHost(doc, widgetCode);
  if (!host.querySelector('.rfm-inbox-close')) {
    const x = doc.createElement('button');
    x.type = 'button';
    x.className = 'rfm-inbox-close';
    x.title = 'Закрыть раздел';
    x.textContent = '×';
    x.style.cssText = 'position:absolute;right:12px;top:8px;z-index:3;width:32px;height:32px;border:0;border-radius:50%;background:#eef2f6;font-size:20px;line-height:32px;cursor:pointer;color:#5f6b78';
    x.addEventListener('click', onClose);
    host.appendChild(x);
  }
  return host;
}

/** Счётчик на пункте меню: amo set_badge, если есть, иначе свой элемент в стиле amo (nav__notifications__counter); при 0 скрыт. */
export function setMenuBadge(self: AmoWidgetSelf, count: number, doc: Document = document): void {
  if (typeof self.set_badge === 'function') {
    try {
      self.set_badge(count > 0 ? count : '');
      return;
    } catch {
      /* старый amo без set_badge */
    }
  }
  const item = doc.querySelector<HTMLElement>('.rfm-nav-item');
  if (!item) return;
  let b = item.querySelector<HTMLElement>('.rfm-menu-badge');
  if (!b) {
    b = doc.createElement('span');
    b.className = 'nav__notifications__counter rfm-menu-badge';
    (item.querySelector('.rfm-nav-icon') ?? item).appendChild(b);
  }
  b.textContent = count > 99 ? '99+' : String(count);
  b.style.display = count > 0 ? '' : 'none';
}

export function createCallbacks(self: AmoWidgetSelf, apiUrl: string = __API_URL__): Callbacks {
  const api = new MessengerApi(self, apiUrl);
  const chat = new ChatApi(api, apiUrl);
  const safe =
    (fn: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => {
      try {
        fn(...args);
      } catch (err) {
        // eslint-disable-next-line no-console -- единственный канал диагностики внутри amo
        console.error('[rf-messenger] widget error', err);
      }
      return true;
    };
  // Окно шаблонов открывается по событию из настроек (общие) и из окна переписки (личные).
  const bindTemplates = () => {
    const flag = document.body as HTMLElement & { __rfmTpl?: boolean };
    if (flag.__rfmTpl) return;
    flag.__rfmTpl = true;
    window.addEventListener('rfm:templates', (e) => {
      const shared = Boolean((e as CustomEvent<{ shared?: boolean }>).detail?.shared);
      void openTemplatesManager(chat, { shared, isAdmin: shared });
    });
  };
  // Значок у пункта меню: счётчик чатов с красным числом, опрос раз в 60 с (SSE — на самой странице раздела).
  let stopInbox: (() => void) | null = null;
  /** Окно переписки, открытое из карточки: закрывается вместе с карточкой (destroy). */
  let closeCardChat: (() => void) | null = null;
  const startBadge = () => {
    const flag = window as Window & { __rfmBadge?: boolean };
    if (flag.__rfmBadge) return;
    flag.__rfmBadge = true;
    const tick = () => void chat.inboxCounters().then((r) => setMenuBadge(self, r.unansweredChats)).catch(() => undefined);
    tick();
    window.setInterval(tick, 60_000);
  };
  const renderInbox = () => {
    const host = inboxHost(document, self.get_settings().widget_code);
    stopInbox?.();
    void mountInbox(chat, host, { onBadge: (n) => setMenuBadge(self, n) }).then((stop) => (stopInbox = stop));
  };
  // Пункт в левом меню — силами виджета: раздел открывается поверх рабочей области, закрывается крестиком или Esc.
  let overlayOpen = false;
  let overlayHref = '';
  let overlayWatch: number | null = null;
  const closeOverlay = () => {
    overlayOpen = false;
    stopInbox?.();
    stopInbox = null;
    document.getElementById(INBOX_CSS_HOST)?.remove();
    document.removeEventListener('keydown', onOverlayKey);
    document.removeEventListener('click', onNavClick, true);
    window.removeEventListener('popstate', closeOverlay);
    if (overlayWatch !== null) window.clearInterval(overlayWatch);
    overlayWatch = null;
    setMenuSelected(document, false);
  };
  // Уход в другой раздел amo: клик по любому другому пункту меню или смена адреса без перезагрузки (amo ходит через
  // pushState, popstate при этом не приходит) — раздел закрывается, иначе он перекрывал страницу (регресс 01.12).
  const onNavClick = (e: MouseEvent) => {
    const t = e.target as Element | null;
    const item = t && typeof t.closest === 'function' ? t.closest('.nav__menu__item, .nav__menu a, #nav a') : null;
    if (item && !item.closest('.rfm-nav-item')) closeOverlay();
  };
  const onOverlayKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && overlayOpen && !document.querySelector('.rfm-cw-menu, .rfm-ib-menu, .rfm-cw-overlay:not(:empty)')) closeOverlay();
  };
  const openOverlay = () => {
    if (overlayOpen) return closeOverlay();
    overlayOpen = true;
    const host = inboxOverlay(document, self.get_settings().widget_code, closeOverlay);
    const mount = host.querySelector<HTMLElement>('.rfm-inbox-mount') ?? host.appendChild(Object.assign(document.createElement('div'), { className: 'rfm-inbox-mount' }));
    mount.style.cssText = 'height:100%';
    stopInbox?.();
    void mountInbox(chat, mount, { onBadge: (n) => setMenuBadge(self, n) }).then((stop) => (stopInbox = stop));
    document.addEventListener('keydown', onOverlayKey);
    // Переход в другой раздел amo (адрес сменился) — раздел закрывается, подсветка снимается.
    window.addEventListener('popstate', closeOverlay);
    document.addEventListener('click', onNavClick, true);
    overlayHref = window.location.href;
    overlayWatch = window.setInterval(() => {
      if (overlayOpen && window.location.href !== overlayHref) closeOverlay();
    }, 300);
    setMenuSelected(document, true);
  };
  const ensureMenuItem = () => {
    const flag = window as Window & { __rfmMenuWatch?: () => void };
    injectMenuItem(document, openOverlay);
    if (overlayOpen) setMenuSelected(document, true);
    // amo перерисовывает меню при переходах — наблюдатель возвращает пункт на место, без таймера.
    if (!flag.__rfmMenuWatch) flag.__rfmMenuWatch = watchMenu(document, () => void (injectMenuItem(document, openOverlay), overlayOpen && setMenuSelected(document, true)));
  };
  return {
    init: safe(() => {
      ensureMenuItem();
      startBadge();
    }),
    /** Публичная интеграция (widget_page в manifest): amo сам зовёт этот колбэк при переходе на страницу пункта. */
    initMenuPage: safe(() => {
      ensureMenuItem();
      renderInbox();
    }),
    bind_actions: safe(() => undefined),
    render: safe(() => {
      const area = self.system?.().area ?? '';
      // Страница раздела: amo передаёт код пункта меню в area; на всякий случай смотрим и на адрес страницы.
      if (isInboxPage(area, window.location?.pathname ?? '')) {
        bindTemplates();
        renderInbox();
        return;
      }
      const ctx = cardContext(self);
      if (!ctx || !self.render_template) return;
      self.render_template({ caption: { class_name: 'rfm-caption' }, body: '', render: renderCardPanel() });
      // Блок виджета вставляется amo; кнопку ловим делегированием (render может вызываться повторно).
      if (!(document.body as HTMLElement & { __rfmFirst?: boolean }).__rfmFirst) {
        (document.body as HTMLElement & { __rfmFirst?: boolean }).__rfmFirst = true;
        document.body.addEventListener('click', (e) => {
          const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-rfm="chat"]');
          if (!btn) return;
          const c = cardContext(self);
          if (!c) return;
          // Окно переписки само показывает экран «Написать», если чатов с контактом ещё нет.
          void openChatWindow(chat, { ctx: c }).then((close) => (closeCardChat = close));
        });
        bindTemplates();
      }
    }),
    settings: safe((...args: unknown[]) => {
      const modal = args[0] as { find?: (sel: string) => { get?: (i: number) => Element | undefined } } | undefined;
      const block = modal?.find?.('.widget_settings_block')?.get?.(0) as HTMLElement | undefined;
      if (!block) return;
      try {
        placeSaveButton(block);
      } catch {
        // Разметка amo изменилась — кнопка остаётся на штатном месте.
      }
      const host = document.createElement('div');
      block.appendChild(host);
      bindTemplates();
      void mountSettings(host, api);
    }),
    advancedSettings: safe(() => {
      const el = document.getElementById(`work-area-${self.get_settings().widget_code}`);
      bindTemplates();
      if (el) void mountSettings(el, api);
    }),
    onSave: () => true,
    destroy: safe(() => {
      closeCardChat?.();
      closeCardChat = null;
      if (overlayOpen) closeOverlay();
      stopInbox?.();
      stopInbox = null;
      document.getElementById(INBOX_CSS_HOST)?.remove();
    }),
  };
}
