// ── OpenClaw Plugin API ──

export interface ToolContext {
  chatId?: string;
  userId?: string;
}

export interface CommandContext {
  chatId?: string;
  userId?: string;
}

export interface ToolDefinition {
  id: string;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    callId: string,
    params: Record<string, unknown>,
    context?: ToolContext,
  ) => Promise<unknown>;
}

export interface CommandDefinition {
  id: string;
  name: string;
  description: string;
  execute: (args: string, context: CommandContext) => Promise<string>;
}

export interface ServiceDefinition {
  id: string;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

export interface Logger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
  debug: (msg: string) => void;
}

export interface OpenClawPluginApi {
  registerTool: (tool: ToolDefinition) => void;
  registerCommand: (command: CommandDefinition) => void;
  registerService: (service: ServiceDefinition) => void;
  registerHook: (hook: Record<string, unknown>) => void;
  logger: Logger;
  config: Record<string, unknown>;
}

// ── Bitrix24 Plugin Config ──

export interface Bitrix24Config {
  authType: 'webhook' | 'oauth';
  webhookUrl?: string;
  domain?: string;
  clientId?: string;
  clientSecret?: string;
  accessToken?: string;
  refreshToken?: string;
  tokenExpiresAt?: number;
  dataDir?: string;
  refreshIntervalHours?: number;
}

// ── Bitrix24 API Response ──

export interface Bitrix24Response<T = unknown> {
  result: T;
  total?: number;
  next?: number;
  time?: {
    start: number;
    finish: number;
    duration: number;
    processing: number;
  };
  error?: string;
  error_description?: string;
}

// ── Bitrix24 Batch Response ──

export interface Bitrix24BatchResponse {
  result: {
    result: Record<string, unknown>;
    result_error: Record<string, { error: string; error_description: string }>;
    result_total: Record<string, number>;
    result_next: Record<string, number>;
  };
}

// ── OAuth Token Response ──

export interface OAuthTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
  domain: string;
  member_id: string;
  server_endpoint: string;
  client_endpoint: string;
}

// ── Token Storage ──

export interface TokenData {
  authType: 'webhook' | 'oauth';
  domain: string;
  webhookUrl?: string;
  clientId?: string;
  clientSecret?: string;
  accessToken?: string;
  refreshToken?: string;
  tokenExpiresAt?: number;
  connectedAt: string;
  status: 'connected' | 'disconnected';
}

// ── CRM Entities ──

export interface BitrixContact {
  ID: string;
  NAME: string;
  LAST_NAME: string;
  PHONE: BitrixMultiField[];
  EMAIL: BitrixMultiField[];
  COMPANY_ID: string;
  [key: string]: unknown;
}

export interface BitrixDeal {
  ID: string;
  TITLE: string;
  STAGE_ID: string;
  CATEGORY_ID: string;
  OPPORTUNITY: string;
  CURRENCY_ID: string;
  CONTACT_ID: string;
  COMPANY_ID: string;
  [key: string]: unknown;
}

export interface BitrixLead {
  ID: string;
  TITLE: string;
  STATUS_ID: string;
  NAME: string;
  LAST_NAME: string;
  PHONE: BitrixMultiField[];
  EMAIL: BitrixMultiField[];
  SOURCE_ID: string;
  [key: string]: unknown;
}

export interface BitrixTask {
  id: string;
  title: string;
  description: string;
  status: number;
  responsibleId: string;
  deadline: string;
  priority: number;
  [key: string]: unknown;
}

export interface BitrixProductRow {
  ID?: number;
  PRODUCT_NAME: string;
  PRICE: number;
  QUANTITY: number;
  DISCOUNT_RATE?: number;
  TAX_RATE?: number;
  [key: string]: unknown;
}

// ── Multi-field (Phone/Email) ──

export interface BitrixMultiField {
  ID?: string;
  VALUE: string;
  VALUE_TYPE: string;
}

// ── Fields Description ──

export interface BitrixFieldDescription {
  type: string;
  title: string;
  isRequired: boolean;
  isMultiple: boolean;
  isReadOnly: boolean;
  [key: string]: unknown;
}

export type BitrixFieldsMap = Record<string, BitrixFieldDescription>;

// ── Batch Command ──

export interface BatchCommand {
  id: string;
  method: string;
  params: Record<string, unknown>;
}
