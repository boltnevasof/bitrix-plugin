import type { BatchCommand } from './types.js';

/**
 * Конвертирует массив команд в формат Bitrix24 batch.
 * Bitrix24 batch принимает URL-encoded строки, не JSON.
 *
 * Пример:
 *   { id: "contact", method: "crm.contact.add", params: { fields: { NAME: "Иванов" } } }
 *   → "crm.contact.add?fields[NAME]=Иванов"
 *
 * Поддержка $result[key] для зависимых подзапросов.
 */
export function buildBatchCommands(commands: BatchCommand[]): Record<string, string> {
  const cmd: Record<string, string> = {};

  for (const command of commands) {
    const encoded = encodeParams(command.params);
    cmd[command.id] = encoded
      ? `${command.method}?${encoded}`
      : command.method;
  }

  return cmd;
}

/**
 * Рекурсивно кодирует параметры в URL-query формат Bitrix24.
 * { fields: { NAME: "Иванов", PHONE: [{ VALUE: "+7..." }] } }
 * → "fields[NAME]=Иванов&fields[PHONE][0][VALUE]=+7..."
 */
function encodeParams(
  obj: Record<string, unknown>,
  prefix: string = '',
): string {
  const parts: string[] = [];

  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}[${key}]` : key;

    if (value === null || value === undefined) continue;

    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (typeof item === 'object' && item !== null) {
          parts.push(encodeParams(item as Record<string, unknown>, `${fullKey}[${i}]`));
        } else {
          parts.push(`${encodeURIComponent(`${fullKey}[${i}]`)}=${encodeURIComponent(String(item))}`);
        }
      }
    } else if (typeof value === 'object') {
      parts.push(encodeParams(value as Record<string, unknown>, fullKey));
    } else {
      // Поддержка $result[key] — не кодировать
      const strValue = String(value);
      if (strValue.startsWith('$result[')) {
        parts.push(`${encodeURIComponent(fullKey)}=${strValue}`);
      } else {
        parts.push(`${encodeURIComponent(fullKey)}=${encodeURIComponent(strValue)}`);
      }
    }
  }

  return parts.filter(Boolean).join('&');
}

/**
 * Разбивает массив команд на чанки по 50 (лимит Bitrix24 batch).
 */
export function chunkCommands(commands: BatchCommand[], size: number = 50): BatchCommand[][] {
  const chunks: BatchCommand[][] = [];
  for (let i = 0; i < commands.length; i += size) {
    chunks.push(commands.slice(i, i + size));
  }
  return chunks;
}
