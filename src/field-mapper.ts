import type { BitrixMultiField, BitrixFieldsMap, Logger } from './types.js';

/**
 * Маппинг полей Bitrix24.
 * - Стандартные поля: UPPERCASE (TITLE, STAGE_ID, NAME, LAST_NAME...)
 * - Пользовательские: UF_CRM_*
 * - Телефоны/email: массив { VALUE, VALUE_TYPE }
 */

// ── Кэш полей ──

const fieldsCache: Map<string, { fields: BitrixFieldsMap; cachedAt: number }> = new Map();
const CACHE_TTL_MS = Number(process.env.BITRIX24_FIELDS_CACHE_TTL_MS ?? String(24 * 60 * 60 * 1000));

export function getCachedFields(entityType: string): BitrixFieldsMap | null {
  const entry = fieldsCache.get(entityType);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > CACHE_TTL_MS) {
    fieldsCache.delete(entityType);
    return null;
  }
  return entry.fields;
}

export function setCachedFields(entityType: string, fields: BitrixFieldsMap): void {
  fieldsCache.set(entityType, { fields, cachedAt: Date.now() });
}

export function clearFieldsCache(): void {
  fieldsCache.clear();
}

// ── Телефоны и Email ──

/**
 * Оборачивает строку телефона в формат Bitrix24 multi-field.
 * "79001234567" → [{ VALUE: "79001234567", VALUE_TYPE: "MOBILE" }]
 */
export function wrapPhone(phone: string, valueType: string = 'MOBILE'): BitrixMultiField[] {
  return [{ VALUE: phone, VALUE_TYPE: valueType }];
}

/**
 * Оборачивает строку email в формат Bitrix24 multi-field.
 * "test@mail.ru" → [{ VALUE: "test@mail.ru", VALUE_TYPE: "WORK" }]
 */
export function wrapEmail(email: string, valueType: string = 'WORK'): BitrixMultiField[] {
  return [{ VALUE: email, VALUE_TYPE: valueType }];
}

/**
 * Обновляет телефон с учётом существующего ID.
 * Без ID старого значения — Bitrix24 добавит дубль.
 */
export function updatePhone(
  existingPhones: BitrixMultiField[],
  newPhone: string,
  valueType: string = 'MOBILE',
): BitrixMultiField[] {
  if (existingPhones.length > 0 && existingPhones[0].ID) {
    return [{ ID: existingPhones[0].ID, VALUE: newPhone, VALUE_TYPE: valueType }];
  }
  return wrapPhone(newPhone, valueType);
}

/**
 * Обновляет email с учётом существующего ID.
 */
export function updateEmail(
  existingEmails: BitrixMultiField[],
  newEmail: string,
  valueType: string = 'WORK',
): BitrixMultiField[] {
  if (existingEmails.length > 0 && existingEmails[0].ID) {
    return [{ ID: existingEmails[0].ID, VALUE: newEmail, VALUE_TYPE: valueType }];
  }
  return wrapEmail(newEmail, valueType);
}

// ── Custom Fields ──

/**
 * Собирает кастомные поля из объекта { field_name: value } в формат Bitrix24.
 * Ожидает ключи вида UF_CRM_* или прямые имена полей.
 */
export function mapCustomFields(
  customFields: Record<string, unknown> | undefined,
  logger: Logger,
): Record<string, unknown> {
  if (!customFields) return {};
  const mapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(customFields)) {
    const upperKey = key.startsWith('UF_CRM_') ? key : key.toUpperCase();
    mapped[upperKey] = value;
    logger.debug(`custom field: ${upperKey} = ${JSON.stringify(value)}`);
  }
  return mapped;
}

// ── Select для обязательного получения UF_* полей ──

export const CRM_SELECT_ALL = ['*', 'UF_*', 'PHONE', 'EMAIL'];
export const CRM_SELECT_STANDARD = ['*', 'UF_*'];
