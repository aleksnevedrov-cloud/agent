import type { Db } from '../db.ts';
import type { SecretBox } from '../crypto.ts';
import { LEAD_CLOSED_STATUSES, phoneTail, type ContactCandidate } from './contact-match.ts';

/** Лимит amoCRM — не больше 7 запросов в секунду на интеграцию: общая очередь на процесс. */
export class RateLimiter {
  private readonly times: number[] = [];
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly perSecond: number,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  /** Ждёт слот; вызовы выстраиваются в порядке обращения. */
  acquire(): Promise<void> {
    const next = this.chain.then(async () => {
      const windowStart = this.now() - 1000;
      while (this.times.length && (this.times[0] ?? 0) <= windowStart) this.times.shift();
      if (this.times.length >= this.perSecond) await this.sleep(Math.max(1, (this.times[0] ?? 0) + 1000 - this.now()));
      this.times.push(this.now());
    });
    this.chain = next.catch(() => undefined);
    return next;
  }
}

/** Ошибка REST API amoCRM: status — HTTP-код ответа (0 — нет связи или нет доступа). */
export class AmoRestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface AmoContactInfo {
  id: number;
  name: string;
  phones: string[];
  responsibleUserId?: number;
}

export interface AmoLeadInfo {
  id: number;
  name: string;
  price: number;
  responsibleUserId: number;
  statusId: number;
  pipelineId: number;
  /** Пользовательские поля сделки: название → значение текстом (для переменных шаблонов). */
  fields: Record<string, string>;
  contactIds: number[];
}

const fieldText = (f: { values?: { value?: unknown; enum?: unknown }[] }): string =>
  (f.values ?? [])
    .map((v) => {
      const val = v.value;
      if (val === null || val === undefined) return '';
      if (typeof val === 'number' && val > 1_000_000_000 && val < 10_000_000_000) return new Date(val * 1000).toLocaleDateString('ru-RU');
      return String(val);
    })
    .filter(Boolean)
    .join(', ');

interface TokenRow {
  baseDomain: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
}

/** Домен аккаунта amo из allowlist (защита от подмены referer: секрет интеграции уходит только в amo). */
export function amoHost(raw: string, allowed: readonly string[]): string | null {
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return null;
  return allowed.some((d) => host.endsWith(`.${d}`)) ? host : null;
}

/**
 * REST API аккаунта amoCRM от имени интеграции «РФ-Мессенджер» (OAuth 2.0).
 * Токены хранятся в БД зашифрованными; обновление — под блокировкой строки,
 * чтобы процессы api и connectors не обменяли один refresh_token дважды.
 */
const USERS_TTL_MS = 10 * 60_000;
const USERS_RETRY_MS = 60_000;
type UsersCache = { at: number; byId: Map<number, { id: number; name: string }>; byAmojo: Map<string, { id: number; name: string }> };

export class AmoRest {
  private readonly f: typeof fetch;
  private readonly limiter: RateLimiter;
  private readonly usersCache = new Map<number, UsersCache>();

  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly opts: { clientId: string; clientSecret: string; redirectUri: string; allowedDomains: readonly string[]; fetch?: typeof fetch; limiter?: RateLimiter },
  ) {
    this.f = opts.fetch ?? fetch;
    this.limiter = opts.limiter ?? new RateLimiter(7);
  }

  private async tokenRequest(host: string, body: Record<string, string>): Promise<Required<TokenResponse>> {
    const res = await this.f(`https://${host}/oauth2/access_token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: this.opts.clientId, client_secret: this.opts.clientSecret, redirect_uri: this.opts.redirectUri, ...body }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await res.json().catch(() => ({}))) as TokenResponse;
    if (!res.ok || !j.access_token || !j.refresh_token || !j.expires_in) throw new AmoRestError(`amoCRM не выдал токен (HTTP ${res.status})`, res.status);
    return j as Required<TokenResponse>;
  }

  private async save(accountId: number, host: string, t: Required<TokenResponse>, c: Pick<Db, 'query'> = this.db): Promise<TokenRow> {
    const row = { baseDomain: host, accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: new Date(Date.now() + t.expires_in * 1000) };
    await c.query(
      `INSERT INTO amo_oauth (account_id, base_domain, access_token, refresh_token, expires_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (account_id) DO UPDATE SET base_domain = EXCLUDED.base_domain, access_token = EXCLUDED.access_token,
         refresh_token = EXCLUDED.refresh_token, expires_at = EXCLUDED.expires_at, updated_at = now()`,
      [accountId, host, this.box.encrypt(row.accessToken), this.box.encrypt(row.refreshToken), row.expiresAt],
    );
    return row;
  }

  /**
   * Код авторизации из перенаправления amo → токены. Аккаунт берётся из ответа amo (/api/v4/account),
   * а не из запроса. Возвращает id аккаунта; isAllowed — проверка по AMO_ACCOUNT_IDS.
   */
  async exchangeCode(referer: string, code: string, isAllowed: (accountId: number) => boolean): Promise<number> {
    const host = amoHost(referer, this.opts.allowedDomains);
    if (!host) throw new AmoRestError('Неизвестный домен amoCRM', 400);
    const t = await this.tokenRequest(host, { grant_type: 'authorization_code', code });
    const res = await this.f(`https://${host}/api/v4/account`, { headers: { authorization: `Bearer ${t.access_token}` }, signal: AbortSignal.timeout(15_000) });
    const acc = (await res.json().catch(() => ({}))) as { id?: number };
    if (!res.ok || !acc.id) throw new AmoRestError(`amoCRM не вернул аккаунт (HTTP ${res.status})`, res.status);
    if (!isAllowed(acc.id)) throw new AmoRestError('Аккаунт не подключён к сервису', 403);
    await this.save(acc.id, host, t);
    return acc.id;
  }

  async connected(accountId: number): Promise<boolean> {
    const r = await this.db.query('SELECT 1 FROM amo_oauth WHERE account_id = $1', [accountId]);
    return r.rows.length > 0;
  }

  /** Действующий токен; за 5 минут до истечения — обновление под блокировкой строки. */
  private async token(accountId: number): Promise<TokenRow> {
    const c = await this.db.connect();
    try {
      await c.query('BEGIN');
      const r = await c.query('SELECT base_domain, access_token, refresh_token, expires_at FROM amo_oauth WHERE account_id = $1 FOR UPDATE', [accountId]);
      const row = r.rows[0];
      if (!row) throw new AmoRestError('Интеграция не авторизована в amoCRM: администратору нужно нажать «Авторизовать» в настройках виджета', 0);
      let t: TokenRow = {
        baseDomain: row.base_domain,
        accessToken: this.box.decrypt(row.access_token),
        refreshToken: this.box.decrypt(row.refresh_token),
        expiresAt: row.expires_at,
      };
      if (t.expiresAt.getTime() - Date.now() < 5 * 60_000) {
        const fresh = await this.tokenRequest(t.baseDomain, { grant_type: 'refresh_token', refresh_token: t.refreshToken }).catch((err: AmoRestError) => {
          throw new AmoRestError(
            err.status === 400 || err.status === 401 ? 'Доступ интеграции к amoCRM истёк: администратору нужно нажать «Авторизовать» в настройках виджета' : err.message,
            err.status,
          );
        });
        t = await this.save(accountId, t.baseDomain, fresh, c);
      }
      await c.query('COMMIT');
      return t;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  private async request<T>(accountId: number, method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<T> {
    const t = await this.token(accountId);
    await this.limiter.acquire();
    const res = await this.f(`https://${t.baseDomain}${path}`, {
      method,
      headers: { authorization: `Bearer ${t.accessToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 204) return {} as T;
    const text = await res.text();
    if (!res.ok) throw new AmoRestError(`amoCRM ${method} ${path.replace(/\?.*$/, '')}: HTTP ${res.status}`, res.status);
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** id сотрудника в API чатов (для исходящих от его имени). */
  async userAmojoId(accountId: number, userId: number): Promise<string | null> {
    const u = await this.request<{ amojo_id?: string }>(accountId, 'GET', `/api/v4/users/${userId}?with=amojo_id`);
    return typeof u.amojo_id === 'string' && u.amojo_id ? u.amojo_id : null;
  }

  /** Контакты сделки с телефонами (основной контакт — первым). */
  async leadContacts(accountId: number, leadId: number): Promise<AmoContactInfo[]> {
    const lead = await this.request<{ _embedded?: { contacts?: { id: number; is_main?: boolean }[] } }>(accountId, 'GET', `/api/v4/leads/${leadId}?with=contacts`);
    const ids = (lead._embedded?.contacts ?? []).sort((a, b) => Number(Boolean(b.is_main)) - Number(Boolean(a.is_main))).map((c) => c.id);
    const out: AmoContactInfo[] = [];
    for (const id of ids.slice(0, 10)) out.push(await this.contact(accountId, id));
    return out;
  }

  async contact(accountId: number, contactId: number): Promise<AmoContactInfo> {
    const c = await this.request<{ id: number; name?: string; responsible_user_id?: number; custom_fields_values?: { field_code?: string; values?: { value?: unknown }[] }[] | null }>(
      accountId,
      'GET',
      `/api/v4/contacts/${contactId}`,
    );
    const phones = (c.custom_fields_values ?? [])
      .filter((f) => f.field_code === 'PHONE')
      .flatMap((f) => f.values ?? [])
      .map((v) => String(v.value ?? '').trim())
      .filter(Boolean);
    return { id: c.id, name: c.name || 'Без имени', phones: [...new Set(phones)], ...(c.responsible_user_id ? { responsibleUserId: c.responsible_user_id } : {}) };
  }

  /** Сделка с ответственным, бюджетом и полями (переменные шаблонов, права менеджера). */
  async lead(accountId: number, leadId: number): Promise<AmoLeadInfo> {
    const l = await this.request<{
      id: number;
      name?: string;
      price?: number;
      responsible_user_id?: number;
      status_id?: number;
      pipeline_id?: number;
      custom_fields_values?: { field_name?: string; values?: { value?: unknown }[] }[] | null;
      _embedded?: { contacts?: { id: number; is_main?: boolean }[] };
    }>(accountId, 'GET', `/api/v4/leads/${leadId}?with=contacts`);
    const fields: Record<string, string> = {};
    for (const f of l.custom_fields_values ?? []) if (f.field_name) fields[f.field_name] = fieldText(f);
    return {
      id: l.id,
      name: l.name ?? '',
      price: Number(l.price ?? 0),
      responsibleUserId: Number(l.responsible_user_id ?? 0),
      statusId: Number(l.status_id ?? 0),
      pipelineId: Number(l.pipeline_id ?? 0),
      fields,
      contactIds: (l._embedded?.contacts ?? []).sort((a, b) => Number(Boolean(b.is_main)) - Number(Boolean(a.is_main))).map((c) => c.id),
    };
  }

  /** Сделки контакта (для «Сделки» в шапке окна). */
  async contactLeads(accountId: number, contactId: number): Promise<{ id: number; name: string; price: number; statusId: number; pipelineId: number }[]> {
    const c = await this.request<{ _embedded?: { leads?: { id: number }[] } }>(accountId, 'GET', `/api/v4/contacts/${contactId}?with=leads`);
    const ids = (c._embedded?.leads ?? []).map((l) => l.id).slice(0, 20);
    if (!ids.length) return [];
    const r = await this.request<{ _embedded?: { leads?: { id: number; name?: string; price?: number; status_id?: number; pipeline_id?: number }[] } }>(
      accountId,
      'GET',
      `/api/v4/leads?${ids.map((id) => `filter[id][]=${id}`).join('&')}`,
    );
    return (r._embedded?.leads ?? []).map((l) => ({ id: l.id, name: l.name ?? `Сделка #${l.id}`, price: Number(l.price ?? 0), statusId: Number(l.status_id ?? 0), pipelineId: Number(l.pipeline_id ?? 0) }));
  }

  /** Имя сотрудника amoCRM (переменная {имя_менеджера}, подпись исходящих в окне). */
  async userName(accountId: number, userId: number): Promise<string> {
    const cached = this.usersCache.get(accountId);
    const known = cached && Date.now() - cached.at < USERS_TTL_MS ? cached.byId.get(userId) : undefined;
    if (known) return known.name;
    const u = await this.request<{ name?: string }>(accountId, 'GET', `/api/v4/users/${userId}`);
    return u.name ?? `Сотрудник ${userId}`;
  }

  /**
   * Сотрудник amoCRM по его id в API чатов (sender.id во вебхуке amojo). В вебхуке вместо имени сотрудника
   * приходит имя профиля чатов (у нас — почта аккаунта), поэтому имя берём из списка пользователей.
   * Список кэшируется на 10 минут; неизвестный id — не чаще раза в минуту перечитываем список.
   */
  async userByAmojoId(accountId: number, amojoId: string): Promise<{ id: number; name: string } | null> {
    let cached = this.usersCache.get(accountId);
    const age = cached ? Date.now() - cached.at : Infinity;
    if (!cached || age >= USERS_TTL_MS || (!cached.byAmojo.has(amojoId) && age >= USERS_RETRY_MS)) {
      cached = await this.loadUsers(accountId);
    }
    return cached.byAmojo.get(amojoId) ?? null;
  }

  private async loadUsers(accountId: number): Promise<UsersCache> {
    const byId = new Map<number, { id: number; name: string }>();
    const byAmojo = new Map<string, { id: number; name: string }>();
    for (let page = 1; page <= 5; page++) {
      const r = await this.request<{ _embedded?: { users?: { id: number; name?: string; amojo_id?: string }[] }; _links?: { next?: unknown } }>(
        accountId,
        'GET',
        `/api/v4/users?with=amojo_id&limit=250&page=${page}`,
      );
      for (const u of r._embedded?.users ?? []) {
        const user = { id: u.id, name: u.name?.trim() || `Сотрудник ${u.id}` };
        byId.set(u.id, user);
        if (u.amojo_id) byAmojo.set(u.amojo_id, user);
      }
      if (!r._links?.next) break;
    }
    const entry = { at: Date.now(), byId, byAmojo };
    this.usersCache.set(accountId, entry);
    return entry;
  }

  /**
   * Контакты с таким телефоном: GET /contacts?query=<10 цифр>&with=leads, затем точное сравнение последних
   * 10 цифр с полем «Телефон» (query у amoCRM нечёткий). Сделки контактов — одним запросом по id (статус и updated_at).
   */
  async contactsByPhone(accountId: number, phone: string): Promise<ContactCandidate[]> {
    const tail = phoneTail(phone);
    if (!tail) return [];
    const r = await this.request<{
      _embedded?: {
        contacts?: {
          id: number;
          name?: string;
          updated_at?: number;
          custom_fields_values?: { field_code?: string; values?: { value?: unknown }[] }[] | null;
          _embedded?: { leads?: { id: number }[] };
        }[];
      };
    }>(accountId, 'GET', `/api/v4/contacts?query=${encodeURIComponent(tail)}&with=leads&limit=50`);
    const contacts = (r._embedded?.contacts ?? []).map((c) => ({
      id: c.id,
      name: c.name ?? '',
      phones: (c.custom_fields_values ?? []).filter((f) => f.field_code === 'PHONE').flatMap((f) => f.values ?? []).map((v) => String(v.value ?? '')),
      updatedAt: Number(c.updated_at ?? 0),
      leadIds: (c._embedded?.leads ?? []).map((l) => l.id),
    }));
    const matched = contacts.filter((c) => c.phones.some((p) => phoneTail(p) === tail));
    const leadIds = [...new Set(matched.flatMap((c) => c.leadIds))].slice(0, 50);
    const leads = new Map<number, { id: number; statusId: number; updatedAt: number }>();
    if (leadIds.length) {
      const lr = await this.request<{ _embedded?: { leads?: { id: number; status_id?: number; updated_at?: number }[] } }>(
        accountId,
        'GET',
        `/api/v4/leads?${leadIds.map((id) => `filter[id][]=${id}`).join('&')}&limit=50`,
      );
      for (const l of lr._embedded?.leads ?? []) leads.set(l.id, { id: l.id, statusId: Number(l.status_id ?? 0), updatedAt: Number(l.updated_at ?? 0) });
    }
    return matched.map((c) => ({
      id: c.id,
      name: c.name,
      phones: c.phones,
      updatedAt: c.updatedAt,
      leads: c.leadIds.map((id) => leads.get(id)).filter((l): l is { id: number; statusId: number; updatedAt: number } => Boolean(l)),
    }));
  }

  /**
   * Контакты, у которых текстовое поле `fieldName` (например «MaxId_WZ» из Wazzup) точно равно `value`:
   * GET /contacts?query=<value>&with=leads, затем точное сравнение (query нечёткий). Сделки — как в contactsByPhone.
   */
  async contactsByField(accountId: number, fieldName: string, value: string): Promise<ContactCandidate[]> {
    const want = value.trim();
    if (!want || !fieldName) return [];
    const r = await this.request<{
      _embedded?: {
        contacts?: {
          id: number;
          name?: string;
          updated_at?: number;
          custom_fields_values?: { field_code?: string; field_name?: string; values?: { value?: unknown }[] }[] | null;
          _embedded?: { leads?: { id: number }[] };
        }[];
      };
    }>(accountId, 'GET', `/api/v4/contacts?query=${encodeURIComponent(want)}&with=leads&limit=50`);
    const matched = (r._embedded?.contacts ?? []).filter((c) => (c.custom_fields_values ?? []).some((f) => (f.field_name === fieldName || f.field_code === fieldName) && (f.values ?? []).some((v) => String(v.value ?? '').trim() === want)));
    const leads = await this.leadsOf(accountId, [...new Set(matched.flatMap((c) => (c._embedded?.leads ?? []).map((l) => l.id)))]);
    return matched.map((c) => ({
      id: c.id,
      name: c.name ?? '',
      phones: (c.custom_fields_values ?? []).filter((f) => f.field_code === 'PHONE').flatMap((f) => f.values ?? []).map((v) => String(v.value ?? '')),
      updatedAt: Number(c.updated_at ?? 0),
      leads: (c._embedded?.leads ?? []).map((l) => leads.get(l.id)).filter((l): l is { id: number; statusId: number; updatedAt: number } => Boolean(l)),
    }));
  }

  /** Сделки по id одним запросом: статус и updated_at (до 50). */
  private async leadsOf(accountId: number, leadIds: number[]): Promise<Map<number, { id: number; statusId: number; updatedAt: number }>> {
    const leads = new Map<number, { id: number; statusId: number; updatedAt: number }>();
    const ids = leadIds.slice(0, 50);
    if (!ids.length) return leads;
    const lr = await this.request<{ _embedded?: { leads?: { id: number; status_id?: number; updated_at?: number }[] } }>(accountId, 'GET', `/api/v4/leads?${ids.map((id) => `filter[id][]=${id}`).join('&')}&limit=50`);
    for (const l of lr._embedded?.leads ?? []) leads.set(l.id, { id: l.id, statusId: Number(l.status_id ?? 0), updatedAt: Number(l.updated_at ?? 0) });
    return leads;
  }

  /** Открыта ли сделка по статусу (142 — успешно, 143 — закрыто). */
  static isOpenLead(statusId: number): boolean {
    return !LEAD_CLOSED_STATUSES.has(statusId);
  }

  /**
   * Владельцы чатов для раздела «Rf Messenger»: по каждому чату API чатов — контакт и сотрудники, которым чат виден
   * (ответственный за контакт и ответственные открытых сделок контакта). Пачками по 40: привязки чатов → контакты → сделки.
   * Чата нет в ответе — контакт не привязан (null).
   */
  async chatOwners(accountId: number, amojoChatIds: readonly string[]): Promise<Map<string, { contactId: number; userIds: number[] } | null>> {
    const out = new Map<string, { contactId: number; userIds: number[] } | null>();
    const chunks = <T>(a: readonly T[]) => Array.from({ length: Math.ceil(a.length / 40) }, (_, i) => a.slice(i * 40, i * 40 + 40));
    const contactOf = new Map<string, number>();
    for (const part of chunks(amojoChatIds)) {
      const r = await this.request<{ _embedded?: { chats?: { chat_id: string; contact_id: number }[] } }>(
        accountId,
        'GET',
        `/api/v4/contacts/chats?${part.map((id) => `chat_id[]=${encodeURIComponent(id)}`).join('&')}`,
      );
      for (const c of r._embedded?.chats ?? []) if (!contactOf.has(c.chat_id)) contactOf.set(c.chat_id, c.contact_id);
    }
    const contacts = new Map<number, { responsible: number; leadIds: number[] }>();
    for (const part of chunks([...new Set(contactOf.values())])) {
      const r = await this.request<{ _embedded?: { contacts?: { id: number; responsible_user_id?: number; _embedded?: { leads?: { id: number }[] } }[] } }>(
        accountId,
        'GET',
        `/api/v4/contacts?with=leads&${part.map((id) => `filter[id][]=${id}`).join('&')}`,
      );
      for (const c of r._embedded?.contacts ?? []) contacts.set(c.id, { responsible: Number(c.responsible_user_id ?? 0), leadIds: (c._embedded?.leads ?? []).map((l) => l.id) });
    }
    const leadOwner = new Map<number, number>();
    for (const part of chunks([...new Set([...contacts.values()].flatMap((c) => c.leadIds))])) {
      const r = await this.request<{ _embedded?: { leads?: { id: number; responsible_user_id?: number; status_id?: number }[] } }>(
        accountId,
        'GET',
        `/api/v4/leads?${part.map((id) => `filter[id][]=${id}`).join('&')}`,
      );
      for (const l of r._embedded?.leads ?? []) if (AmoRest.isOpenLead(Number(l.status_id ?? 0))) leadOwner.set(l.id, Number(l.responsible_user_id ?? 0));
    }
    for (const id of amojoChatIds) {
      const contactId = contactOf.get(id);
      const c = contactId ? contacts.get(contactId) : undefined;
      if (!contactId || !c) {
        out.set(id, null);
        continue;
      }
      const userIds = [c.responsible, ...c.leadIds.map((l) => leadOwner.get(l) ?? 0)].filter((n) => n > 0);
      out.set(id, { contactId, userIds: [...new Set(userIds)] });
    }
    return out;
  }

  /** Контакты, к которым привязан чат API чатов. */
  async chatContacts(accountId: number, amojoChatId: string): Promise<number[]> {
    const r = await this.request<{ _embedded?: { chats?: { contact_id: number }[] } }>(accountId, 'GET', `/api/v4/contacts/chats?chat_id[]=${encodeURIComponent(amojoChatId)}`);
    return (r._embedded?.chats ?? []).map((c) => c.contact_id);
  }

  /** Поиск контактов по имени или номеру (для «Привязать контакт»). */
  async searchContacts(accountId: number, q: string): Promise<AmoContactInfo[]> {
    const r = await this.request<{ _embedded?: { contacts?: { id: number; name?: string; custom_fields_values?: { field_code?: string; values?: { value?: unknown }[] }[] | null }[] } }>(
      accountId,
      'GET',
      `/api/v4/contacts?query=${encodeURIComponent(q.trim().slice(0, 100))}&limit=20`,
    );
    return (r._embedded?.contacts ?? []).map((c) => ({
      id: c.id,
      name: c.name || 'Без имени',
      phones: (c.custom_fields_values ?? []).filter((f) => f.field_code === 'PHONE').flatMap((f) => f.values ?? []).map((v) => String(v.value ?? '').trim()).filter(Boolean),
    }));
  }

  /** Новый контакт с телефоном (для «Создать сделку» из чата без контакта). */
  async createContact(accountId: number, name: string, phone: string | null): Promise<number> {
    const body = [{ name: name.slice(0, 200), ...(phone ? { custom_fields_values: [{ field_code: 'PHONE', values: [{ value: phone, enum_code: 'WORK' }] }] } : {}) }];
    const r = await this.request<{ _embedded?: { contacts?: { id: number }[] } }>(accountId, 'POST', '/api/v4/contacts', body);
    const id = r._embedded?.contacts?.[0]?.id;
    if (!id) throw new AmoRestError('amoCRM не вернул id контакта', 502);
    return id;
  }

  /** Новая сделка у контакта (воронка и этап — по умолчанию аккаунта). */
  async createLead(accountId: number, name: string, contactId: number): Promise<number> {
    const r = await this.request<{ _embedded?: { leads?: { id: number }[] } }>(accountId, 'POST', '/api/v4/leads', [{ name: name.slice(0, 200), _embedded: { contacts: [{ id: contactId }] } }]);
    const id = r._embedded?.leads?.[0]?.id;
    if (!id) throw new AmoRestError('amoCRM не вернул id сделки', 502);
    return id;
  }

  /** Чаты API чатов, привязанные к контактам: id чата amo → id контакта. */
  async contactChats(accountId: number, contactIds: readonly number[]): Promise<{ chatId: string; contactId: number }[]> {
    if (!contactIds.length) return [];
    const r = await this.request<{ _embedded?: { chats?: { chat_id: string; contact_id: number }[] } }>(
      accountId,
      'GET',
      `/api/v4/contacts/chats?${contactIds.map((id) => `contact_id[]=${id}`).join('&')}`,
    );
    return (r._embedded?.chats ?? []).map((c) => ({ chatId: c.chat_id, contactId: c.contact_id }));
  }

  /** Привязка чата API чатов к контакту — чат появляется в карточке контакта и его сделок. Уже привязанный к нему — без повтора. */
  /** Id поля контакта по названию (или коду); кэш на процесс. */
  private readonly contactFieldIds = new Map<string, number | null>();
  async contactFieldId(accountId: number, fieldName: string): Promise<number | null> {
    const key = `${accountId}:${fieldName}`;
    if (this.contactFieldIds.has(key)) return this.contactFieldIds.get(key) ?? null;
    let id: number | null = null;
    for (let page = 1; page <= 5 && id === null; page++) {
      const r = await this.request<{ _embedded?: { custom_fields?: { id: number; name?: string; code?: string | null }[] } }>(accountId, 'GET', `/api/v4/contacts/custom_fields?limit=250&page=${page}`);
      const list = r._embedded?.custom_fields ?? [];
      id = list.find((f) => f.name === fieldName || f.code === fieldName)?.id ?? null;
      if (list.length < 250) break;
    }
    this.contactFieldIds.set(key, id);
    return id;
  }

  /**
   * Записать значение в текстовое поле контакта (пометка id собеседника MAX). Уже записано — без запроса на запись.
   * 'nofield' — такого поля в аккаунте нет.
   */
  async setContactField(accountId: number, contactId: number, fieldName: string, value: string): Promise<'set' | 'same' | 'nofield'> {
    const fieldId = await this.contactFieldId(accountId, fieldName);
    if (!fieldId) return 'nofield';
    const c = await this.request<{ custom_fields_values?: { field_id: number; values?: { value?: unknown }[] }[] | null }>(accountId, 'GET', `/api/v4/contacts/${contactId}`);
    const cur = (c.custom_fields_values ?? []).find((f) => f.field_id === fieldId)?.values?.map((v) => String(v.value ?? '')) ?? [];
    if (cur.includes(value)) return 'same';
    await this.request(accountId, 'PATCH', `/api/v4/contacts/${contactId}`, { custom_fields_values: [{ field_id: fieldId, values: [{ value }] }] });
    return 'set';
  }

  /**
   * Перепривязать чат к другому контакту (окно переписки: «Перенести в сделку»). Отдельного метода отвязки в API нет;
   * amo допускает повторную привязку (id связи меняется при изменении привязки), поэтому POST и затем проверка.
   */
  async relinkChat(accountId: number, amojoChatId: string, contactId: number): Promise<void> {
    const q = `/api/v4/contacts/chats?chat_id[]=${encodeURIComponent(amojoChatId)}`;
    const before = await this.request<{ _embedded?: { chats?: { contact_id: number }[] } }>(accountId, 'GET', q);
    if ((before._embedded?.chats ?? []).some((c) => c.contact_id === contactId)) return;
    await this.request(accountId, 'POST', '/api/v4/contacts/chats', [{ chat_id: amojoChatId, contact_id: contactId }]);
    const after = await this.request<{ _embedded?: { chats?: { contact_id: number }[] } }>(accountId, 'GET', q);
    if (!(after._embedded?.chats ?? []).some((c) => c.contact_id === contactId))
      throw new AmoRestError('amoCRM не перенёс чат к контакту этой сделки. Объедините два контакта в amoCRM («Объединить» в списке контактов) — чат перейдёт вместе с ними', 409);
  }

  async linkChat(accountId: number, amojoChatId: string, contactId: number): Promise<void> {
    const linked = await this.request<{ _embedded?: { chats?: { contact_id: number }[] } }>(
      accountId,
      'GET',
      `/api/v4/contacts/chats?chat_id[]=${encodeURIComponent(amojoChatId)}`,
    );
    const contacts = (linked._embedded?.chats ?? []).map((c) => c.contact_id);
    if (contacts.includes(contactId)) return;
    if (contacts.length) throw new AmoRestError('Этот чат мессенджера уже привязан к другому контакту в amoCRM', 409);
    await this.request(accountId, 'POST', '/api/v4/contacts/chats', [{ chat_id: amojoChatId, contact_id: contactId }]);
  }
}
