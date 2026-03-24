import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiClient } from './api-client.js';
import { TokenStore, refreshOAuthToken } from './auth.js';
import {
  wrapPhone,
  wrapEmail,
  updatePhone,
  updateEmail,
  mapCustomFields,
  getCachedFields,
  setCachedFields,
  CRM_SELECT_ALL,
  CRM_SELECT_STANDARD,
} from './field-mapper.js';
import type {
  OpenClawPluginApi,
  Bitrix24Config,
  BitrixContact,
  BitrixDeal,
  BitrixLead,
  BitrixTask,
  BitrixProductRow,
  BitrixMultiField,
  BitrixFieldsMap,
  BatchCommand,
} from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ENV = {
  AUTH_TYPE: process.env.BITRIX24_AUTH_TYPE ?? '',
  WEBHOOK_URL: process.env.BITRIX24_WEBHOOK_URL ?? '',
  DOMAIN: process.env.BITRIX24_DOMAIN ?? '',
  CLIENT_ID: process.env.BITRIX24_CLIENT_ID ?? '',
  CLIENT_SECRET: process.env.BITRIX24_CLIENT_SECRET ?? '',
  ACCESS_TOKEN: process.env.BITRIX24_ACCESS_TOKEN ?? '',
  REFRESH_TOKEN: process.env.BITRIX24_REFRESH_TOKEN ?? '',
  REFRESH_INTERVAL_HOURS: Number(process.env.BITRIX24_REFRESH_INTERVAL_HOURS ?? '0'),
  REFRESH_BUFFER_MS: Number(process.env.BITRIX24_REFRESH_BUFFER_MS ?? String(10 * 60 * 1000)),
  DATA_DIR: process.env.BITRIX24_DATA_DIR ?? '',
};

export default function openclawBitrix24(api: OpenClawPluginApi): void {
  // ── Config (env приоритетнее pluginConfig) ──
  const pluginConfig = (api.config as Record<string, unknown>)['openclaw-bitrix24'] as
    | Partial<Bitrix24Config>
    | undefined;

  const authType = ENV.AUTH_TYPE || pluginConfig?.authType || 'webhook';
  const webhookUrl = ENV.WEBHOOK_URL || pluginConfig?.webhookUrl || '';
  const domain = ENV.DOMAIN || pluginConfig?.domain || '';
  const refreshIntervalHours = ENV.REFRESH_INTERVAL_HOURS || pluginConfig?.refreshIntervalHours || 0.5;
  const dataDir = path.resolve(
    __dirname,
    '..',
    ENV.DATA_DIR || pluginConfig?.dataDir || 'data',
  );

  // ── Dependencies ──
  const tokenStore = new TokenStore(dataDir, api.logger);
  const client = new ApiClient(tokenStore, pluginConfig ?? {}, api.logger);

  let refreshTimer: ReturnType<typeof setInterval> | null = null;

  // ══════════════════════════════════════
  //  SERVICE: auth + token refresh
  // ══════════════════════════════════════

  api.registerService({
    id: 'bitrix24-auth',
    start: async () => {
      await tokenStore.load();
      const tokenData = tokenStore.get();

      // Инициализация клиента
      if (tokenData) {
        client.configure({
          authType: tokenData.authType,
          webhookUrl: tokenData.webhookUrl,
          domain: tokenData.domain,
          accessToken: tokenData.accessToken,
        });
      } else {
        client.configure({
          authType: authType as 'webhook' | 'oauth',
          webhookUrl,
          domain,
          accessToken: ENV.ACCESS_TOKEN || pluginConfig?.accessToken,
        });
      }

      // Health check
      const healthy = await client.healthCheck();
      if (healthy) {
        api.logger.info('Bitrix24: подключение активно');
        if (tokenData) await tokenStore.updateStatus('connected');
      } else {
        api.logger.warn('Bitrix24: подключение неактивно');
        if (tokenData) await tokenStore.updateStatus('disconnected');
      }

      // OAuth: фоновый refresh каждые refreshIntervalHours
      if (authType === 'oauth') {
        const intervalMs = refreshIntervalHours * 60 * 60 * 1000;

        const doRefresh = async () => {
          const td = tokenStore.get();
          if (!td || td.authType !== 'oauth') return;
          if (!td.clientId || !td.clientSecret || !td.refreshToken) return;

          const expiresAt = td.tokenExpiresAt ?? 0;

          if (Date.now() + ENV.REFRESH_BUFFER_MS < expiresAt) return;

          try {
            const locked = await tokenStore.acquireLock();
            if (!locked) return;

            try {
              const result = await refreshOAuthToken(
                td.clientId,
                td.clientSecret,
                td.refreshToken,
                api.logger,
              );
              client.updateAccessToken(result.access_token);
              await tokenStore.updateTokens(
                result.access_token,
                result.refresh_token,
                result.expires_in,
              );
            } finally {
              await tokenStore.releaseLock();
            }
          } catch (err) {
            api.logger.error(`OAuth refresh error: ${(err as Error).message}`);
            await tokenStore.updateStatus('disconnected');
          }
        };

        await doRefresh();
        refreshTimer = setInterval(doRefresh, intervalMs);
      }

      api.logger.info('Bitrix24 auth сервис запущен');
    },
    stop: async () => {
      if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = null;
      }
      api.logger.info('Bitrix24 auth сервис остановлен');
    },
  });

  // ══════════════════════════════════════
  //  Утилиты
  // ══════════════════════════════════════

  function ensureConnected(): void {
    const td = tokenStore.get();
    if (td && td.status === 'disconnected') {
      throw new Error('Подключение к Bitrix24 потеряно. Проверьте настройки через /b24');
    }
  }

  /**
   * Оборачивает execute-функцию tool'а в try/catch.
   * При ошибке возвращает { error: "..." } вместо необработанного exception.
   * Паттерн аналогичный ya-clients.
   */
  function safe<T>(
    fn: (callId: string, params: Record<string, unknown>) => Promise<T>,
  ): (callId: string, params: Record<string, unknown>) => Promise<T | { error: string }> {
    return async (callId, params) => {
      try {
        return await fn(callId, params);
      } catch (err) {
        const message = (err as Error).message ?? 'Неизвестная ошибка';
        api.logger.error(`Tool error: ${message}`);
        return { error: message };
      }
    };
  }

  /**
   * Валидация webhook URL.
   * Формат: https://{subdomain}.bitrix24.{tld}/rest/{user_id}/{token}/
   */
  function validateWebhookUrl(url: string): { valid: boolean; domain?: string; error?: string } {
    try {
      const parsed = new URL(url.trim().replace(/\/$/, ''));
      const hostname = parsed.hostname;

      // Проверяем домен *.bitrix24.com / *.bitrix24.ru и т.д.
      if (!/\.bitrix24\.\w+$/.test(hostname)) {
        return { valid: false, error: 'URL должен быть на домене *.bitrix24.com или *.bitrix24.ru' };
      }

      // Проверяем путь /rest/{user_id}/{token}
      if (!/^\/rest\/\d+\/[a-zA-Z0-9]+\/?$/.test(parsed.pathname)) {
        return { valid: false, error: 'Неверный формат webhook URL. Ожидается: https://домен.bitrix24.com/rest/{user_id}/{token}/' };
      }

      return { valid: true, domain: hostname };
    } catch {
      return { valid: false, error: 'Невалидный URL' };
    }
  }

  // ══════════════════════════════════════
  //  TOOLS: Подключение
  // ══════════════════════════════════════

  api.registerTool({
    id: 'bitrix24_connect_webhook',
    name: 'bitrix24_connect_webhook',
    description:
      'Подключить Bitrix24 через Webhook URL. Пользователь создаёт входящий вебхук в Битрикс24 (Приложения → Разработчикам → Другое → Входящий вебхук) с правами CRM, Задачи, Уведомления, копирует URL и передаёт сюда.',
    parameters: {
      type: 'object',
      properties: {
        webhook_url: {
          type: 'string',
          description: 'URL входящего вебхука, напр. https://mycompany.bitrix24.com/rest/1/abc123xyz/',
        },
      },
      required: ['webhook_url'],
    },
    execute: safe(async (_callId, params) => {
      const url = (params.webhook_url as string).trim();

      // 1. Валидация формата URL
      const validation = validateWebhookUrl(url);
      if (!validation.valid) {
        return { error: validation.error };
      }

      // 2. Тестовый запрос — проверяем что URL рабочий
      client.configure({
        authType: 'webhook',
        webhookUrl: url,
        domain: validation.domain,
      });

      const healthy = await client.healthCheck();
      if (!healthy) {
        return {
          error: 'Webhook URL не работает. Проверьте что вебхук активен и имеет нужные права (CRM, Задачи, Уведомления).',
        };
      }

      // 3. Сохраняем зашифрованный токен
      await tokenStore.save({
        authType: 'webhook',
        domain: validation.domain!,
        webhookUrl: url,
        connectedAt: new Date().toISOString(),
        status: 'connected',
      });

      api.logger.info(`Bitrix24 подключён: ${validation.domain}`);

      return {
        success: true,
        domain: validation.domain,
        message: `Bitrix24 подключён! Портал: ${validation.domain}`,
      };
    }),
  });

  api.registerTool({
    id: 'bitrix24_connect_oauth',
    name: 'bitrix24_connect_oauth',
    description:
      'Подключить Bitrix24 через OAuth. Нужны client_id, client_secret, access_token и refresh_token от зарегистрированного приложения.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Домен портала, напр. mycompany.bitrix24.com' },
        client_id: { type: 'string', description: 'Client ID приложения' },
        client_secret: { type: 'string', description: 'Client Secret приложения' },
        access_token: { type: 'string', description: 'Access Token' },
        refresh_token: { type: 'string', description: 'Refresh Token' },
      },
      required: ['domain', 'client_id', 'client_secret', 'access_token', 'refresh_token'],
    },
    execute: safe(async (_callId, params) => {
      const portalDomain = (params.domain as string).trim();

      // 1. Тестовый запрос
      client.configure({
        authType: 'oauth',
        domain: portalDomain,
        accessToken: params.access_token as string,
      });

      const healthy = await client.healthCheck();
      if (!healthy) {
        return { error: 'OAuth токен не работает. Проверьте credentials.' };
      }

      // 2. Сохраняем
      await tokenStore.save({
        authType: 'oauth',
        domain: portalDomain,
        clientId: params.client_id as string,
        clientSecret: params.client_secret as string,
        accessToken: params.access_token as string,
        refreshToken: params.refresh_token as string,
        tokenExpiresAt: Date.now() + 3600 * 1000, // 1 час
        connectedAt: new Date().toISOString(),
        status: 'connected',
      });

      api.logger.info(`Bitrix24 OAuth подключён: ${portalDomain}`);

      return {
        success: true,
        domain: portalDomain,
        message: `Bitrix24 подключён через OAuth! Портал: ${portalDomain}`,
      };
    }),
  });

  api.registerTool({
    id: 'bitrix24_disconnect',
    name: 'bitrix24_disconnect',
    description: 'Отключить Bitrix24 от Delegato.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
    execute: async () => {
      try {
        await tokenStore.updateStatus('disconnected');
        api.logger.info('Bitrix24 отключён');
        return { success: true, message: 'Bitrix24 отключён.' };
      } catch (err) {
        return { error: (err as Error).message };
      }
    },
  });

  // ══════════════════════════════════════
  //  TOOLS: Контакты
  // ══════════════════════════════════════

  api.registerTool({
    id: 'bitrix24_create_contact',
    name: 'bitrix24_create_contact',
    description: 'Создать контакт в Bitrix24. phone и email оборачиваются автоматически.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Имя (обязательно)' },
        last_name: { type: 'string', description: 'Фамилия' },
        phone: { type: 'string', description: 'Телефон' },
        phone_type: { type: 'string', description: 'Тип телефона: WORK, MOBILE, HOME', default: 'MOBILE' },
        email: { type: 'string', description: 'Email' },
        email_type: { type: 'string', description: 'Тип email: WORK, HOME', default: 'WORK' },
        company_id: { type: 'number', description: 'ID компании' },
        custom_fields: { type: 'object', description: 'Кастомные поля (UF_CRM_*)' },
      },
      required: ['name'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const fields: Record<string, unknown> = {
        NAME: params.name,
      };
      if (params.last_name) fields.LAST_NAME = params.last_name;
      if (params.phone) fields.PHONE = wrapPhone(params.phone as string, (params.phone_type as string) ?? 'MOBILE');
      if (params.email) fields.EMAIL = wrapEmail(params.email as string, (params.email_type as string) ?? 'WORK');
      if (params.company_id) fields.COMPANY_ID = params.company_id;

      Object.assign(fields, mapCustomFields(params.custom_fields as Record<string, unknown>, api.logger));

      const res = await client.call<number>('crm.contact.add', { fields });
      return { id: res.result };
    }),
  });

  api.registerTool({
    id: 'bitrix24_get_contact',
    name: 'bitrix24_get_contact',
    description: 'Получить контакт по ID. Возвращает все поля включая кастомные (UF_CRM_*).',
    parameters: {
      type: 'object',
      properties: {
        contact_id: { type: 'number', description: 'ID контакта' },
      },
      required: ['contact_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const res = await client.call<BitrixContact>('crm.contact.get', {
        id: params.contact_id,
        select: CRM_SELECT_ALL,
      });
      return res.result;
    }),
  });

  api.registerTool({
    id: 'bitrix24_search_contacts',
    name: 'bitrix24_search_contacts',
    description: 'Найти контакты по фильтрам. Пагинация по 50 записей.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Поиск по имени/фамилии' },
        phone: { type: 'string', description: 'Поиск по телефону (LIKE)' },
        email: { type: 'string', description: 'Поиск по email' },
        name: { type: 'string', description: 'Фильтр по имени' },
        limit: { type: 'number', description: 'Лимит (по умолчанию 50)' },
      },
      required: [],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const filter: Record<string, unknown> = {};
      if (params.query) {
        filter['%NAME'] = params.query;
      }
      if (params.phone) {
        filter['%PHONE'] = params.phone;
      }
      if (params.email) {
        filter['%EMAIL'] = params.email;
      }
      if (params.name) {
        filter['NAME'] = params.name;
      }

      const res = await client.call<BitrixContact[]>('crm.contact.list', {
        filter,
        select: CRM_SELECT_ALL,
        order: { ID: 'DESC' },
        start: 0,
      });

      const contacts = res.result ?? [];
      return {
        count: res.total ?? contacts.length,
        contacts: contacts.slice(0, (params.limit as number) ?? 50).map((c) => ({
          id: c.ID,
          NAME: c.NAME,
          LAST_NAME: c.LAST_NAME,
          PHONE: c.PHONE,
          EMAIL: c.EMAIL,
          COMPANY_ID: c.COMPANY_ID,
        })),
      };
    }),
  });

  api.registerTool({
    id: 'bitrix24_update_contact',
    name: 'bitrix24_update_contact',
    description:
      'Обновить контакт. При обновлении телефона/email — GET перед UPDATE чтобы избежать дублей.',
    parameters: {
      type: 'object',
      properties: {
        contact_id: { type: 'number', description: 'ID контакта (обязательно)' },
        name: { type: 'string', description: 'Имя' },
        last_name: { type: 'string', description: 'Фамилия' },
        phone: { type: 'string', description: 'Телефон' },
        phone_type: { type: 'string', description: 'Тип телефона', default: 'MOBILE' },
        email: { type: 'string', description: 'Email' },
        email_type: { type: 'string', description: 'Тип email', default: 'WORK' },
        custom_fields: { type: 'object', description: 'Кастомные поля (UF_CRM_*)' },
      },
      required: ['contact_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const fields: Record<string, unknown> = {};
      if (params.name) fields.NAME = params.name;
      if (params.last_name) fields.LAST_NAME = params.last_name;

      // GET перед UPDATE если обновляются PHONE/EMAIL
      if (params.phone || params.email) {
        const current = await client.call<BitrixContact>('crm.contact.get', {
          id: params.contact_id,
          select: ['PHONE', 'EMAIL'],
        });

        if (params.phone) {
          const existingPhones = (current.result?.PHONE ?? []) as BitrixMultiField[];
          fields.PHONE = updatePhone(existingPhones, params.phone as string, (params.phone_type as string) ?? 'MOBILE');
        }
        if (params.email) {
          const existingEmails = (current.result?.EMAIL ?? []) as BitrixMultiField[];
          fields.EMAIL = updateEmail(existingEmails, params.email as string, (params.email_type as string) ?? 'WORK');
        }
      }

      Object.assign(fields, mapCustomFields(params.custom_fields as Record<string, unknown>, api.logger));

      const res = await client.call<boolean>('crm.contact.update', {
        id: params.contact_id,
        fields,
      });
      return { success: res.result, id: params.contact_id };
    }),
  });

  api.registerTool({
    id: 'bitrix24_delete_contact',
    name: 'bitrix24_delete_contact',
    description: 'Удалить контакт',
    parameters: {
      type: 'object',
      properties: {
        contact_id: { type: 'number', description: 'ID контакта' },
      },
      required: ['contact_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const res = await client.call<boolean>('crm.contact.delete', { id: params.contact_id });
      return { success: res.result };
    }),
  });

  // ══════════════════════════════════════
  //  TOOLS: Сделки
  // ══════════════════════════════════════

  api.registerTool({
    id: 'bitrix24_create_deal',
    name: 'bitrix24_create_deal',
    description:
      'Создать сделку. stage_id — ID стадии воронки. category_id — ID направления (0 = общая воронка).',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Название сделки (обязательно)' },
        contact_id: { type: 'number', description: 'ID контакта' },
        company_id: { type: 'number', description: 'ID компании' },
        stage_id: { type: 'string', description: 'ID стадии воронки' },
        category_id: { type: 'number', description: 'ID направления (воронки), 0 = общая' },
        opportunity: { type: 'number', description: 'Сумма сделки' },
        currency_id: { type: 'string', description: 'Код валюты (RUB, USD, EUR)' },
        custom_fields: { type: 'object', description: 'Кастомные поля (UF_CRM_*)' },
      },
      required: ['title'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const fields: Record<string, unknown> = {
        TITLE: params.title,
      };
      if (params.contact_id) fields.CONTACT_ID = params.contact_id;
      if (params.company_id) fields.COMPANY_ID = params.company_id;
      if (params.stage_id) fields.STAGE_ID = params.stage_id;
      if (params.category_id !== undefined) fields.CATEGORY_ID = params.category_id;
      if (params.opportunity !== undefined) fields.OPPORTUNITY = params.opportunity;
      if (params.currency_id) fields.CURRENCY_ID = params.currency_id;

      Object.assign(fields, mapCustomFields(params.custom_fields as Record<string, unknown>, api.logger));

      const res = await client.call<number>('crm.deal.add', { fields });
      return { id: res.result };
    }),
  });

  api.registerTool({
    id: 'bitrix24_get_deal',
    name: 'bitrix24_get_deal',
    description: 'Получить сделку по ID. Возвращает все поля включая кастомные.',
    parameters: {
      type: 'object',
      properties: {
        deal_id: { type: 'number', description: 'ID сделки' },
      },
      required: ['deal_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const res = await client.call<BitrixDeal>('crm.deal.get', {
        id: params.deal_id,
        select: CRM_SELECT_STANDARD,
      });
      return res.result;
    }),
  });

  api.registerTool({
    id: 'bitrix24_search_deals',
    name: 'bitrix24_search_deals',
    description: 'Найти сделки по фильтрам. Пагинация по 50.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Поиск по названию' },
        stage_id: { type: 'string', description: 'Фильтр по стадии' },
        category_id: { type: 'number', description: 'Фильтр по направлению' },
        contact_id: { type: 'number', description: 'Фильтр по контакту' },
        responsible_id: { type: 'number', description: 'Фильтр по ответственному' },
        limit: { type: 'number', description: 'Лимит (по умолчанию 50)' },
      },
      required: [],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const filter: Record<string, unknown> = {};
      if (params.query) filter['%TITLE'] = params.query;
      if (params.stage_id) filter['STAGE_ID'] = params.stage_id;
      if (params.category_id !== undefined) filter['CATEGORY_ID'] = params.category_id;
      if (params.contact_id) filter['CONTACT_ID'] = params.contact_id;
      if (params.responsible_id) filter['ASSIGNED_BY_ID'] = params.responsible_id;

      const res = await client.call<BitrixDeal[]>('crm.deal.list', {
        filter,
        select: CRM_SELECT_STANDARD,
        order: { ID: 'DESC' },
        start: 0,
      });

      const deals = res.result ?? [];
      return {
        count: res.total ?? deals.length,
        deals: deals.slice(0, (params.limit as number) ?? 50).map((d) => ({
          id: d.ID,
          TITLE: d.TITLE,
          STAGE_ID: d.STAGE_ID,
          CATEGORY_ID: d.CATEGORY_ID,
          OPPORTUNITY: d.OPPORTUNITY,
          CONTACT_ID: d.CONTACT_ID,
        })),
      };
    }),
  });

  api.registerTool({
    id: 'bitrix24_update_deal',
    name: 'bitrix24_update_deal',
    description: 'Обновить сделку. Не нужен предварительный GET.',
    parameters: {
      type: 'object',
      properties: {
        deal_id: { type: 'number', description: 'ID сделки (обязательно)' },
        title: { type: 'string', description: 'Название' },
        stage_id: { type: 'string', description: 'Стадия' },
        category_id: { type: 'number', description: 'Направление' },
        opportunity: { type: 'number', description: 'Сумма' },
        contact_id: { type: 'number', description: 'ID контакта' },
        custom_fields: { type: 'object', description: 'Кастомные поля' },
      },
      required: ['deal_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const fields: Record<string, unknown> = {};
      if (params.title) fields.TITLE = params.title;
      if (params.stage_id) fields.STAGE_ID = params.stage_id;
      if (params.category_id !== undefined) fields.CATEGORY_ID = params.category_id;
      if (params.opportunity !== undefined) fields.OPPORTUNITY = params.opportunity;
      if (params.contact_id) fields.CONTACT_ID = params.contact_id;

      Object.assign(fields, mapCustomFields(params.custom_fields as Record<string, unknown>, api.logger));

      const res = await client.call<boolean>('crm.deal.update', {
        id: params.deal_id,
        fields,
      });
      return { success: res.result, id: params.deal_id };
    }),
  });

  api.registerTool({
    id: 'bitrix24_delete_deal',
    name: 'bitrix24_delete_deal',
    description: 'Удалить сделку',
    parameters: {
      type: 'object',
      properties: {
        deal_id: { type: 'number', description: 'ID сделки' },
      },
      required: ['deal_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const res = await client.call<boolean>('crm.deal.delete', { id: params.deal_id });
      return { success: res.result };
    }),
  });

  api.registerTool({
    id: 'bitrix24_add_deal_product',
    name: 'bitrix24_add_deal_product',
    description:
      'Добавить товар в сделку. GET текущих товаров → добавить → SET (productrows.set полностью заменяет массив).',
    parameters: {
      type: 'object',
      properties: {
        deal_id: { type: 'number', description: 'ID сделки (обязательно)' },
        product_name: { type: 'string', description: 'Название товара (обязательно)' },
        price: { type: 'number', description: 'Цена' },
        quantity: { type: 'number', description: 'Количество', default: 1 },
        discount_rate: { type: 'number', description: 'Процент скидки' },
        tax_rate: { type: 'number', description: 'Процент налога' },
      },
      required: ['deal_id', 'product_name'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();

      // GET текущие товары чтобы не потерять их
      const currentRes = await client.call<BitrixProductRow[]>('crm.deal.productrows.get', {
        id: params.deal_id,
      });
      const currentRows = currentRes.result ?? [];

      // Добавляем новый товар
      const newRow: Record<string, unknown> = {
        PRODUCT_NAME: params.product_name,
        PRICE: params.price ?? 0,
        QUANTITY: params.quantity ?? 1,
      };
      if (params.discount_rate !== undefined) newRow.DISCOUNT_RATE = params.discount_rate;
      if (params.tax_rate !== undefined) newRow.TAX_RATE = params.tax_rate;

      const allRows = [...currentRows, newRow];

      // SET полностью заменяет — поэтому передаём все товары
      const res = await client.call<boolean>('crm.deal.productrows.set', {
        id: params.deal_id,
        rows: allRows,
      });
      return { success: res.result };
    }),
  });

  // ══════════════════════════════════════
  //  TOOLS: Лиды
  // ══════════════════════════════════════

  api.registerTool({
    id: 'bitrix24_create_lead',
    name: 'bitrix24_create_lead',
    description: 'Создать лид в Bitrix24.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Название лида (обязательно)' },
        name: { type: 'string', description: 'Имя' },
        last_name: { type: 'string', description: 'Фамилия' },
        phone: { type: 'string', description: 'Телефон' },
        email: { type: 'string', description: 'Email' },
        source_id: { type: 'string', description: 'Источник (CALL, WEB, EMAIL и т.д.)' },
        custom_fields: { type: 'object', description: 'Кастомные поля' },
      },
      required: ['title'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const fields: Record<string, unknown> = {
        TITLE: params.title,
      };
      if (params.name) fields.NAME = params.name;
      if (params.last_name) fields.LAST_NAME = params.last_name;
      if (params.phone) fields.PHONE = wrapPhone(params.phone as string);
      if (params.email) fields.EMAIL = wrapEmail(params.email as string);
      if (params.source_id) fields.SOURCE_ID = params.source_id;

      Object.assign(fields, mapCustomFields(params.custom_fields as Record<string, unknown>, api.logger));

      const res = await client.call<number>('crm.lead.add', { fields });
      return { id: res.result };
    }),
  });

  api.registerTool({
    id: 'bitrix24_get_lead',
    name: 'bitrix24_get_lead',
    description: 'Получить лид по ID.',
    parameters: {
      type: 'object',
      properties: {
        lead_id: { type: 'number', description: 'ID лида' },
      },
      required: ['lead_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const res = await client.call<BitrixLead>('crm.lead.get', {
        id: params.lead_id,
        select: CRM_SELECT_ALL,
      });
      return res.result;
    }),
  });

  api.registerTool({
    id: 'bitrix24_search_leads',
    name: 'bitrix24_search_leads',
    description: 'Найти лиды по фильтрам.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Поиск по названию' },
        status_id: { type: 'string', description: 'Фильтр по статусу' },
        source_id: { type: 'string', description: 'Фильтр по источнику' },
        responsible_id: { type: 'number', description: 'Фильтр по ответственному' },
        limit: { type: 'number', description: 'Лимит (по умолчанию 50)' },
      },
      required: [],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const filter: Record<string, unknown> = {};
      if (params.query) filter['%TITLE'] = params.query;
      if (params.status_id) filter['STATUS_ID'] = params.status_id;
      if (params.source_id) filter['SOURCE_ID'] = params.source_id;
      if (params.responsible_id) filter['ASSIGNED_BY_ID'] = params.responsible_id;

      const res = await client.call<BitrixLead[]>('crm.lead.list', {
        filter,
        select: CRM_SELECT_ALL,
        order: { ID: 'DESC' },
        start: 0,
      });

      const leads = res.result ?? [];
      return {
        count: res.total ?? leads.length,
        leads: leads.slice(0, (params.limit as number) ?? 50).map((l) => ({
          id: l.ID,
          TITLE: l.TITLE,
          STATUS_ID: l.STATUS_ID,
          NAME: l.NAME,
          LAST_NAME: l.LAST_NAME,
          PHONE: l.PHONE,
          EMAIL: l.EMAIL,
        })),
      };
    }),
  });

  api.registerTool({
    id: 'bitrix24_update_lead',
    name: 'bitrix24_update_lead',
    description: 'Обновить лид. Не нужен предварительный GET.',
    parameters: {
      type: 'object',
      properties: {
        lead_id: { type: 'number', description: 'ID лида (обязательно)' },
        title: { type: 'string', description: 'Название' },
        status_id: { type: 'string', description: 'Статус' },
        name: { type: 'string', description: 'Имя' },
        phone: { type: 'string', description: 'Телефон' },
        custom_fields: { type: 'object', description: 'Кастомные поля' },
      },
      required: ['lead_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const fields: Record<string, unknown> = {};
      if (params.title) fields.TITLE = params.title;
      if (params.status_id) fields.STATUS_ID = params.status_id;
      if (params.name) fields.NAME = params.name;
      if (params.phone) fields.PHONE = wrapPhone(params.phone as string);

      Object.assign(fields, mapCustomFields(params.custom_fields as Record<string, unknown>, api.logger));

      const res = await client.call<boolean>('crm.lead.update', {
        id: params.lead_id,
        fields,
      });
      return { success: res.result, id: params.lead_id };
    }),
  });

  api.registerTool({
    id: 'bitrix24_delete_lead',
    name: 'bitrix24_delete_lead',
    description: 'Удалить лид',
    parameters: {
      type: 'object',
      properties: {
        lead_id: { type: 'number', description: 'ID лида' },
      },
      required: ['lead_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const res = await client.call<boolean>('crm.lead.delete', { id: params.lead_id });
      return { success: res.result };
    }),
  });

  // ══════════════════════════════════════
  //  TOOLS: Задачи
  // ══════════════════════════════════════

  api.registerTool({
    id: 'bitrix24_create_task',
    name: 'bitrix24_create_task',
    description:
      'Создать задачу. DEADLINE формат ISO 8601 с таймзоной. priority: 0=низкий, 1=средний, 2=высокий.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Название задачи (обязательно)' },
        description: { type: 'string', description: 'Описание' },
        responsible_id: { type: 'number', description: 'ID ответственного' },
        deadline: { type: 'string', description: 'Дедлайн (ISO 8601)' },
        priority: { type: 'number', description: '0=низкий, 1=средний, 2=высокий' },
      },
      required: ['title'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const fields: Record<string, unknown> = {
        TITLE: params.title,
      };
      if (params.description) fields.DESCRIPTION = params.description;
      if (params.responsible_id) fields.RESPONSIBLE_ID = params.responsible_id;
      if (params.deadline) fields.DEADLINE = params.deadline;
      if (params.priority !== undefined) fields.PRIORITY = params.priority;

      const res = await client.call<{ task: { id: number } }>('tasks.task.add', { fields });
      return { id: res.result?.task?.id ?? res.result };
    }),
  });

  api.registerTool({
    id: 'bitrix24_get_task',
    name: 'bitrix24_get_task',
    description: 'Получить задачу по ID.',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: 'ID задачи' },
      },
      required: ['task_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const res = await client.call<{ task: BitrixTask }>('tasks.task.get', {
        taskId: params.task_id,
      });
      return res.result?.task ?? res.result;
    }),
  });

  api.registerTool({
    id: 'bitrix24_list_tasks',
    name: 'bitrix24_list_tasks',
    description: 'Список задач с фильтрами.',
    parameters: {
      type: 'object',
      properties: {
        responsible_id: { type: 'number', description: 'Фильтр по ответственному' },
        status: { type: 'number', description: 'Фильтр по статусу (2=ждёт, 3=в работе, 4=ожидание контроля, 5=завершена, 6=отложена)' },
        limit: { type: 'number', description: 'Лимит (по умолчанию 50)' },
      },
      required: [],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const filter: Record<string, unknown> = {};
      if (params.responsible_id) filter['RESPONSIBLE_ID'] = params.responsible_id;
      if (params.status) filter['STATUS'] = params.status;

      const res = await client.call<{ tasks: BitrixTask[] }>('tasks.task.list', {
        filter,
        select: ['ID', 'TITLE', 'STATUS', 'DEADLINE', 'PRIORITY', 'RESPONSIBLE_ID', 'DESCRIPTION'],
        order: { ID: 'DESC' },
        start: 0,
      });

      const tasks = res.result?.tasks ?? [];
      return {
        count: res.total ?? tasks.length,
        tasks: tasks.slice(0, (params.limit as number) ?? 50).map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          deadline: t.deadline,
          priority: t.priority,
          responsibleId: t.responsibleId,
        })),
      };
    }),
  });

  api.registerTool({
    id: 'bitrix24_update_task',
    name: 'bitrix24_update_task',
    description: 'Обновить задачу.',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: 'ID задачи (обязательно)' },
        title: { type: 'string', description: 'Название' },
        description: { type: 'string', description: 'Описание' },
        deadline: { type: 'string', description: 'Дедлайн (ISO 8601)' },
        priority: { type: 'number', description: '0=низкий, 1=средний, 2=высокий' },
        responsible_id: { type: 'number', description: 'ID ответственного' },
      },
      required: ['task_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const fields: Record<string, unknown> = {};
      if (params.title) fields.TITLE = params.title;
      if (params.description) fields.DESCRIPTION = params.description;
      if (params.deadline) fields.DEADLINE = params.deadline;
      if (params.priority !== undefined) fields.PRIORITY = params.priority;
      if (params.responsible_id) fields.RESPONSIBLE_ID = params.responsible_id;

      await client.call<{ task: { id: number } }>('tasks.task.update', {
        taskId: params.task_id,
        fields,
      });
      return { success: true, id: params.task_id };
    }),
  });

  api.registerTool({
    id: 'bitrix24_complete_task',
    name: 'bitrix24_complete_task',
    description: 'Завершить задачу. Отдельный метод, не update.',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: 'ID задачи' },
      },
      required: ['task_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      await client.call('tasks.task.complete', { taskId: params.task_id });
      return { success: true };
    }),
  });

  api.registerTool({
    id: 'bitrix24_delete_task',
    name: 'bitrix24_delete_task',
    description: 'Удалить задачу',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: 'ID задачи' },
      },
      required: ['task_id'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      await client.call('tasks.task.delete', { taskId: params.task_id });
      return { success: true };
    }),
  });

  // ══════════════════════════════════════
  //  TOOLS: Уведомления
  // ══════════════════════════════════════

  api.registerTool({
    id: 'bitrix24_send_notification',
    name: 'bitrix24_send_notification',
    description:
      'Отправить персональное уведомление пользователю Bitrix24 (появится в колокольчике).',
    parameters: {
      type: 'object',
      properties: {
        user_id: { type: 'number', description: 'ID пользователя Bitrix24 (обязательно)' },
        message: { type: 'string', description: 'Текст уведомления (обязательно)' },
      },
      required: ['user_id', 'message'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const res = await client.call<number>('im.notify.personal.add', {
        USER_ID: params.user_id,
        MESSAGE: params.message,
      });
      return { success: true, id: res.result };
    }),
  });

  // ══════════════════════════════════════
  //  TOOLS: Таймлайн
  // ══════════════════════════════════════

  api.registerTool({
    id: 'bitrix24_add_comment',
    name: 'bitrix24_add_comment',
    description:
      'Добавить комментарий в таймлайн сущности CRM. ENTITY_TYPE — строка: "deal", "lead", "contact", "company".',
    parameters: {
      type: 'object',
      properties: {
        entity_type: {
          type: 'string',
          description: 'Тип сущности: deal, lead, contact, company',
          enum: ['deal', 'lead', 'contact', 'company'],
        },
        entity_id: { type: 'number', description: 'ID сущности (обязательно)' },
        comment: { type: 'string', description: 'Текст комментария (обязательно)' },
      },
      required: ['entity_type', 'entity_id', 'comment'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const res = await client.call<number>('crm.timeline.comment.add', {
        fields: {
          ENTITY_ID: params.entity_id,
          ENTITY_TYPE: params.entity_type,
          COMMENT: params.comment,
        },
      });
      return { id: res.result };
    }),
  });

  // ══════════════════════════════════════
  //  TOOLS: Batch
  // ══════════════════════════════════════

  api.registerTool({
    id: 'bitrix24_batch',
    name: 'bitrix24_batch',
    description:
      'Выполнить до 50 операций за один HTTP-запрос. Подзапросы могут ссылаться на результаты предыдущих через $result[key].',
    parameters: {
      type: 'object',
      properties: {
        commands: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Ключ подзапроса' },
              method: { type: 'string', description: 'Метод API (crm.contact.add и т.д.)' },
              params: { type: 'object', description: 'Параметры метода' },
            },
            required: ['id', 'method', 'params'],
          },
          description: 'Массив команд (до 50)',
        },
        halt: { type: 'number', description: '0 = продолжать при ошибке, 1 = остановиться', default: 0 },
      },
      required: ['commands'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const commands = params.commands as BatchCommand[];
      const halt = (params.halt as 0 | 1) ?? 0;

      const res = await client.batch(commands, halt);

      const resultData = res.result?.result ?? {};
      const errors = res.result?.result_error ?? {};

      return {
        results: resultData,
        errors: Object.keys(errors).length > 0 ? errors : undefined,
      };
    }),
  });

  // ══════════════════════════════════════
  //  TOOLS: Кастомные поля
  // ══════════════════════════════════════

  api.registerTool({
    id: 'bitrix24_get_fields',
    name: 'bitrix24_get_fields',
    description:
      'Получить список полей сущности CRM (включая кастомные UF_CRM_*). Результат кэшируется на 24 часа.',
    parameters: {
      type: 'object',
      properties: {
        entity_type: {
          type: 'string',
          description: 'Тип сущности: contact, deal, lead',
          enum: ['contact', 'deal', 'lead'],
        },
      },
      required: ['entity_type'],
    },
    execute: safe(async (_callId, params) => {
      ensureConnected();
      const entityType = params.entity_type as string;

      // Проверяем кэш
      const cached = getCachedFields(entityType);
      if (cached) {
        return { fields: cached, cached: true };
      }

      const res = await client.call<BitrixFieldsMap>(`crm.${entityType}.fields`);
      const fields = res.result;

      // Кэшируем на 24 часа
      setCachedFields(entityType, fields);

      return { fields, cached: false };
    }),
  });

  // ══════════════════════════════════════
  //  COMMAND: /b24
  // ══════════════════════════════════════

  api.registerCommand({
    id: 'b24',
    name: 'b24',
    description: 'Статус подключения Bitrix24, информация о портале',
    execute: async (args) => {
      const tokenData = tokenStore.get();

      if (args.trim() === 'disconnect') {
        await tokenStore.updateStatus('disconnected');
        return 'Bitrix24 отключён.';
      }

      if (!tokenData || tokenData.status === 'disconnected') {
        return [
          'Bitrix24: не подключён',
          '',
          'Для подключения:',
          '  Webhook: настройте webhookUrl в конфиге или передайте URL вебхука',
          '  OAuth: настройте clientId, clientSecret, accessToken, refreshToken',
        ].join('\n');
      }

      const healthy = await client.healthCheck();

      const lines = [
        `Bitrix24: ${healthy ? 'подключён' : 'ошибка подключения'}`,
        `Домен: ${tokenData.domain}`,
        `Тип авторизации: ${tokenData.authType}`,
        `Подключён: ${tokenData.connectedAt}`,
        `Статус: ${tokenData.status}`,
      ];

      if (tokenData.authType === 'oauth' && tokenData.tokenExpiresAt) {
        const expiresIn = Math.round((tokenData.tokenExpiresAt - Date.now()) / 60000);
        lines.push(`Токен истекает через: ${expiresIn} мин`);
      }

      return lines.join('\n');
    },
  });

  api.logger.info('Плагин openclaw-bitrix24 инициализирован');
}
