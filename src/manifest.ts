/**
 * Provider capability manifest (mandate section 8): what an adapter declares about itself. The manifest is data, validated before an adapter
 * can be registered (WS2 provider registry). Registration never authorises production: approval, certification and activation are separate
 * control-plane steps. A manifest carries NO secret values: credentials are declared by name and resolved from secret references.
 */
import { CAPABILITY_IDS, EVIDENCE_LABELS, isCapabilityId, type CapabilityId, type EvidenceLabel } from './capabilities';
import { isIsoCurrency } from './iso4217';
import { METHOD_FAMILIES, methodById, type MethodFamily } from './methods';
import { PAY_EVENT_TYPES, type PayEventType } from './types';
import { PORT_ANY_OF, PORT_METHODS, type ProviderAdapter } from './ports';

export const MANIFEST_SCHEMA_VERSION = 1 as const;
export type MerchantOperatingModel = 'MERCHANT_OWNED_ACCOUNT' | 'PLATFORM_SUB_MERCHANT' | 'PLATFORM_ACCOUNT' | 'MARKETPLACE_SPLIT';
export const MERCHANT_OPERATING_MODELS: readonly MerchantOperatingModel[] = ['MERCHANT_OWNED_ACCOUNT', 'PLATFORM_SUB_MERCHANT', 'PLATFORM_ACCOUNT', 'MARKETPLACE_SPLIT'];
export type BusinessOperatingModel = 'STANDALONE' | 'MARKETPLACE' | 'SAAS_BILLING';
export const BUSINESS_OPERATING_MODELS: readonly BusinessOperatingModel[] = ['STANDALONE', 'MARKETPLACE', 'SAAS_BILLING'];
export type IdempotencySupport = 'NATIVE_KEY' | 'NATURAL_KEY' | 'NONE';

export interface ManifestCapability {
  id: CapabilityId;
  /** Method families or catalogue ids this capability covers (empty = all the adapter's methods). */
  methods?: string[];
  countries?: string[];
  currencies?: string[];
  evidence: EvidenceLabel;
  notes?: string;
}
export interface ProviderManifest {
  schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  providerId: string;
  displayName: string;
  adapterVersion: string;
  /** pay-contract major this adapter was built against (`^1`). */
  contractRange: string;
  supportedApiVersions: string[];
  countries: string[];
  currencies: string[];
  methods: string[];
  capabilities: ManifestCapability[];
  /** Every capability not implemented, with the reason (docs absent, provider does not offer it, needs approval...). */
  unsupported: { id: CapabilityId; reason: string }[];
  merchantModels: MerchantOperatingModel[];
  businessModels: BusinessOperatingModel[];
  requiredCredentials: { name: string; kind: 'api_key' | 'secret_key' | 'hmac_secret' | 'webhook_secret' | 'certificate' | 'private_key' | 'public_key' | 'password'; description: string; publicSafe?: boolean }[];
  requiredConfiguration: { name: string; type: 'string' | 'number' | 'boolean' | 'string[]' | 'number[]' | 'url'; required: boolean; description: string }[];
  webhooks: { signatureScheme: string; events: { providerEvent: string; mapsTo: PayEventType[] }[]; replayProtection: 'TIMESTAMP' | 'EVENT_ID' | 'NONE'; notes?: string };
  idempotency: Partial<Record<CapabilityId, IdempotencySupport>> & { windowHours?: number };
  retryRestrictions: { operation: string; rule: string }[];
  settlement: { model: 'PROVIDER_SETTLES_MERCHANT' | 'PROVIDER_SETTLES_PLATFORM' | 'BANK_RAIL' | 'NONE'; currencies: string[]; typicalDelayDays?: number; reportFormats: string[] };
  tokenPortability: 'NONE' | 'NETWORK_TOKEN' | 'PROVIDER_EXPORT' | 'NOT_APPLICABLE';
  sandbox: { available: boolean; limits: string[]; docsUrl?: string };
  prerequisites: { kind: 'REGULATORY' | 'COMMERCIAL' | 'TECHNICAL' | 'COMPANY_REGISTRATION'; text: string }[];
  docs: { url: string; title: string; retrievedOn?: string }[];
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const PROVIDER_ID = /^[a-z][a-z0-9_]{1,39}$/;
const COUNTRY = /^[A-Z]{2}$/;
const SECRETISH = /((?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|egy_sk_[A-Za-z0-9_]{8,}|whsec_[A-Za-z0-9]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

export interface ManifestIssue { path: string; message: string }
const methodOk = (m: string) => !!methodById(m) || (METHOD_FAMILIES as readonly string[]).includes(m);

/** Structural and semantic validation. Returns every problem (not just the first). */
export function validateManifest(input: unknown): { ok: boolean; issues: ManifestIssue[] } {
  const issues: ManifestIssue[] = []; const add = (path: string, message: string) => issues.push({ path, message });
  const m = input as ProviderManifest;
  if (!m || typeof m !== 'object') return { ok: false, issues: [{ path: '', message: 'manifest must be an object' }] };
  if (m.schemaVersion !== MANIFEST_SCHEMA_VERSION) add('schemaVersion', `must be ${MANIFEST_SCHEMA_VERSION}`);
  if (typeof m.providerId !== 'string' || !PROVIDER_ID.test(m.providerId)) add('providerId', 'lower-case id, 2-40 chars [a-z0-9_]');
  if (typeof m.displayName !== 'string' || !m.displayName.trim()) add('displayName', 'required');
  if (typeof m.adapterVersion !== 'string' || !SEMVER.test(m.adapterVersion)) add('adapterVersion', 'semver required');
  if (typeof m.contractRange !== 'string' || !/^\^\d+(\.\d+){0,2}$/.test(m.contractRange)) add('contractRange', 'caret range of the pay-contract major, e.g. ^1');
  const arr = (k: keyof ProviderManifest) => { if (!Array.isArray(m[k])) { add(String(k), 'array required'); return [] as unknown[]; } return m[k] as unknown[]; };
  arr('supportedApiVersions').forEach((v, i) => { if (typeof v !== 'string' || !v) add(`supportedApiVersions[${i}]`, 'string required'); });
  const countries = arr('countries'); if (!countries.length) add('countries', 'at least one country');
  countries.forEach((c, i) => { if (typeof c !== 'string' || !COUNTRY.test(c)) add(`countries[${i}]`, 'ISO 3166-1 alpha-2'); });
  const currencies = arr('currencies'); if (!currencies.length) add('currencies', 'at least one currency');
  currencies.forEach((c, i) => { if (!isIsoCurrency(c)) add(`currencies[${i}]`, `unknown ISO 4217 code ${String(c)}`); });
  const methods = arr('methods'); methods.forEach((x, i) => { if (typeof x !== 'string' || !methodOk(x)) add(`methods[${i}]`, `unknown method ${String(x)} (use a catalogue id or family)`); });

  const caps = arr('capabilities') as ManifestCapability[]; const seen = new Set<string>();
  caps.forEach((c, i) => {
    const p = `capabilities[${i}]`;
    if (!c || !isCapabilityId(c.id)) { add(`${p}.id`, `unknown capability ${String(c?.id)}`); return; }
    if (seen.has(c.id)) add(`${p}.id`, `duplicate capability ${c.id}`); seen.add(c.id);
    if (!(EVIDENCE_LABELS as readonly string[]).includes(c.evidence)) add(`${p}.evidence`, 'evidence label required');
    if (c.evidence === 'SANDBOX_VERIFIED' || c.evidence === 'PRODUCTION_VERIFIED') { if (!c.notes || !/\d{4}-\d{2}-\d{2}/.test(c.notes)) add(`${p}.notes`, `${c.evidence} needs a dated note naming the run (never claimed without a real external interaction)`); }
    (c.countries ?? []).forEach((x, j) => { if (!countries.includes(x)) add(`${p}.countries[${j}]`, `${x} not in manifest countries`); });
    (c.currencies ?? []).forEach((x, j) => { if (!currencies.includes(x)) add(`${p}.currencies[${j}]`, `${x} not in manifest currencies`); });
    (c.methods ?? []).forEach((x, j) => { if (!methodOk(x)) add(`${p}.methods[${j}]`, `unknown method ${x}`); });
  });
  const uns = arr('unsupported') as ProviderManifest['unsupported'];
  uns.forEach((u, i) => {
    if (!u || !isCapabilityId(u.id)) add(`unsupported[${i}].id`, 'unknown capability');
    else if (seen.has(u.id)) add(`unsupported[${i}].id`, `${u.id} is both supported and unsupported`);
    if (!u?.reason || u.reason.trim().length < 5) add(`unsupported[${i}].reason`, 'a reason is required');
  });
  const declared = new Set([...caps.map((c) => c?.id), ...uns.map((u) => u?.id)]);
  for (const id of CAPABILITY_IDS) if (!declared.has(id)) add('capabilities', `capability ${id} is neither supported nor declared unsupported`);
  if (!seen.has('webhook') && !seen.has('status_inquiry') && (seen.has('acceptance') || seen.has('hosted_checkout'))) add('capabilities', 'an accepting adapter needs webhook or status_inquiry to learn outcomes');

  arr('merchantModels').forEach((x, i) => { if (!(MERCHANT_OPERATING_MODELS as readonly unknown[]).includes(x)) add(`merchantModels[${i}]`, 'unknown model'); });
  arr('businessModels').forEach((x, i) => { if (!(BUSINESS_OPERATING_MODELS as readonly unknown[]).includes(x)) add(`businessModels[${i}]`, 'unknown model'); });
  const creds = arr('requiredCredentials') as ProviderManifest['requiredCredentials'];
  const names = new Set<string>();
  creds.forEach((c, i) => { if (!c?.name || !/^[A-Z][A-Z0-9_]*$/.test(c.name)) add(`requiredCredentials[${i}].name`, 'UPPER_SNAKE name'); if (names.has(c?.name)) add(`requiredCredentials[${i}].name`, 'duplicate'); names.add(c?.name); if ('value' in (c as object)) add(`requiredCredentials[${i}]`, 'credential VALUES never go in a manifest'); });
  (arr('requiredConfiguration') as ProviderManifest['requiredConfiguration']).forEach((c, i) => { if (!c?.name || !/^[A-Z][A-Z0-9_]*$/.test(c.name)) add(`requiredConfiguration[${i}].name`, 'UPPER_SNAKE name'); if (names.has(c?.name)) add(`requiredConfiguration[${i}].name`, 'clashes with a credential name'); });
  if (!m.webhooks || typeof m.webhooks.signatureScheme !== 'string') add('webhooks.signatureScheme', 'required (use "none" only with status_inquiry polling)');
  else (m.webhooks.events ?? []).forEach((e, i) => (e?.mapsTo ?? []).forEach((t, j) => { if (!(PAY_EVENT_TYPES as readonly string[]).includes(t)) add(`webhooks.events[${i}].mapsTo[${j}]`, `unknown event ${t}`); }));
  if (seen.has('webhook') && m.webhooks?.signatureScheme === 'none') add('webhooks.signatureScheme', 'a webhook capability must verify signatures');
  if (!m.idempotency || typeof m.idempotency !== 'object') add('idempotency', 'required');
  if (!m.settlement || !Array.isArray(m.settlement.currencies)) add('settlement', 'required');
  if (!m.sandbox || typeof m.sandbox.available !== 'boolean') add('sandbox.available', 'required');
  if (!Array.isArray(m.docs) || !m.docs.length) add('docs', 'link the official documentation the adapter was built from (no speculative integrations)');
  else m.docs.forEach((d, i) => { if (typeof d?.url !== 'string' || !/^https:\/\//.test(d.url) || /TODO/i.test(d.url)) add(`docs[${i}].url`, 'https link to the official documentation required (TODO placeholders are refused)'); });
  if (SECRETISH.test(JSON.stringify(m))) add('', 'manifest contains something that looks like a secret value');
  return { ok: issues.length === 0, issues };
}

/** The adapter implements exactly what its manifest declares: declared capabilities have their port methods, undeclared ports are absent. */
export function checkAdapterConformance(a: ProviderAdapter): { ok: boolean; issues: ManifestIssue[] } {
  const v = validateManifest(a.manifest); const issues = [...v.issues];
  const declared = new Set((a.manifest.capabilities ?? []).map((c) => c.id));
  for (const id of CAPABILITY_IDS) {
    const port = (a.ports as Record<string, Record<string, unknown> | undefined>)[id];
    if (declared.has(id)) {
      if (!port) { issues.push({ path: `ports.${id}`, message: 'declared in the manifest but no port' }); continue; }
      for (const fn of PORT_METHODS[id]) if (typeof port[fn] !== 'function') issues.push({ path: `ports.${id}.${fn}`, message: 'missing method' });
      const any = PORT_ANY_OF[id]; if (any && !any.some((fn) => typeof port[fn] === 'function')) issues.push({ path: `ports.${id}`, message: `needs one of ${any.join(', ')}` });
    } else if (port) issues.push({ path: `ports.${id}`, message: 'port implemented but not declared in the manifest' });
  }
  return { ok: issues.length === 0, issues };
}

/** JSON Schema (2020-12) of the manifest, for non-TypeScript tooling and the control plane UI. The TS validator above is stricter (cross-field rules). */
export const PROVIDER_MANIFEST_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://kiorly.com/schemas/kiorly-pay/provider-manifest.v1.json',
  title: 'Kiorly Pay provider capability manifest v1',
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'providerId', 'displayName', 'adapterVersion', 'contractRange', 'supportedApiVersions', 'countries', 'currencies', 'methods', 'capabilities', 'unsupported', 'merchantModels', 'businessModels', 'requiredCredentials', 'requiredConfiguration', 'webhooks', 'idempotency', 'retryRestrictions', 'settlement', 'tokenPortability', 'sandbox', 'prerequisites', 'docs'],
  properties: {
    schemaVersion: { const: 1 },
    providerId: { type: 'string', pattern: PROVIDER_ID.source },
    displayName: { type: 'string', minLength: 1 },
    adapterVersion: { type: 'string', pattern: SEMVER.source },
    contractRange: { type: 'string', pattern: '^\\^\\d+(\\.\\d+){0,2}$' },
    supportedApiVersions: { type: 'array', items: { type: 'string', minLength: 1 } },
    countries: { type: 'array', minItems: 1, items: { type: 'string', pattern: COUNTRY.source } },
    currencies: { type: 'array', minItems: 1, items: { type: 'string', pattern: '^[A-Z]{3}$' } },
    methods: { type: 'array', items: { type: 'string' } },
    capabilities: { type: 'array', items: { type: 'object', required: ['id', 'evidence'], additionalProperties: false, properties: {
      id: { enum: [...CAPABILITY_IDS] }, methods: { type: 'array', items: { type: 'string' } }, countries: { type: 'array', items: { type: 'string' } },
      currencies: { type: 'array', items: { type: 'string' } }, evidence: { enum: [...EVIDENCE_LABELS] }, notes: { type: 'string' } } } },
    unsupported: { type: 'array', items: { type: 'object', required: ['id', 'reason'], additionalProperties: false, properties: { id: { enum: [...CAPABILITY_IDS] }, reason: { type: 'string', minLength: 5 } } } },
    merchantModels: { type: 'array', items: { enum: [...MERCHANT_OPERATING_MODELS] } },
    businessModels: { type: 'array', items: { enum: [...BUSINESS_OPERATING_MODELS] } },
    requiredCredentials: { type: 'array', items: { type: 'object', required: ['name', 'kind', 'description'], additionalProperties: false, properties: {
      name: { type: 'string', pattern: '^[A-Z][A-Z0-9_]*$' }, kind: { enum: ['api_key', 'secret_key', 'hmac_secret', 'webhook_secret', 'certificate', 'private_key', 'public_key', 'password'] }, description: { type: 'string' }, publicSafe: { type: 'boolean' } } } },
    requiredConfiguration: { type: 'array', items: { type: 'object', required: ['name', 'type', 'required', 'description'], additionalProperties: false, properties: {
      name: { type: 'string', pattern: '^[A-Z][A-Z0-9_]*$' }, type: { enum: ['string', 'number', 'boolean', 'string[]', 'number[]', 'url'] }, required: { type: 'boolean' }, description: { type: 'string' } } } },
    webhooks: { type: 'object', required: ['signatureScheme', 'events', 'replayProtection'], properties: {
      signatureScheme: { type: 'string' }, replayProtection: { enum: ['TIMESTAMP', 'EVENT_ID', 'NONE'] }, notes: { type: 'string' },
      events: { type: 'array', items: { type: 'object', required: ['providerEvent', 'mapsTo'], properties: { providerEvent: { type: 'string' }, mapsTo: { type: 'array', items: { enum: [...PAY_EVENT_TYPES] } } } } } } },
    idempotency: { type: 'object', properties: { windowHours: { type: 'number' } }, additionalProperties: { enum: ['NATIVE_KEY', 'NATURAL_KEY', 'NONE'] } },
    retryRestrictions: { type: 'array', items: { type: 'object', required: ['operation', 'rule'], properties: { operation: { type: 'string' }, rule: { type: 'string' } } } },
    settlement: { type: 'object', required: ['model', 'currencies', 'reportFormats'], properties: { model: { enum: ['PROVIDER_SETTLES_MERCHANT', 'PROVIDER_SETTLES_PLATFORM', 'BANK_RAIL', 'NONE'] }, currencies: { type: 'array', items: { type: 'string' } }, typicalDelayDays: { type: 'number' }, reportFormats: { type: 'array', items: { type: 'string' } } } },
    tokenPortability: { enum: ['NONE', 'NETWORK_TOKEN', 'PROVIDER_EXPORT', 'NOT_APPLICABLE'] },
    sandbox: { type: 'object', required: ['available', 'limits'], properties: { available: { type: 'boolean' }, limits: { type: 'array', items: { type: 'string' } }, docsUrl: { type: 'string' } } },
    prerequisites: { type: 'array', items: { type: 'object', required: ['kind', 'text'], properties: { kind: { enum: ['REGULATORY', 'COMMERCIAL', 'TECHNICAL', 'COMPANY_REGISTRATION'] }, text: { type: 'string' } } } },
    docs: { type: 'array', minItems: 1, items: { type: 'object', required: ['url', 'title'], properties: { url: { type: 'string' }, title: { type: 'string' }, retrievedOn: { type: 'string' } } } },
  },
} as const;

export const familiesOfManifest = (m: Pick<ProviderManifest, 'methods'>): MethodFamily[] => [...new Set(m.methods.map((x) => (methodById(x)?.family ?? x) as MethodFamily))];

/** Every capability not in `supported` becomes an `unsupported` entry: an explicit reason per id, or the default reason. */
export function fillUnsupported(supported: readonly ManifestCapability[], reasons: Partial<Record<CapabilityId, string>>, defaultReason: string): ProviderManifest['unsupported'] {
  const have = new Set(supported.map((c) => c.id));
  return CAPABILITY_IDS.filter((id) => !have.has(id)).map((id) => ({ id, reason: reasons[id] ?? defaultReason }));
}
