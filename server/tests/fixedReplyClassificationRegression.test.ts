import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as enterpriseMatch from '../repositories/enterpriseMatch.js';
import type { EnterpriseRow } from '../repositories/enterpriseRepository.js';
import * as blockedSenders from '../services/blockedWhatsappSenders.js';
import type { ClassifyLeadConversationInput } from '../services/leadClassificationService.js';
import { __resolveAiSettingsForTest, type AiPurpose, type EnterpriseAiSettings, type GlobalAiSettings } from '../services/enterpriseAiSettingsService.js';
import * as inboundText from '../utils/whatsappInboundMessageText.js';
import * as commercialFlowState from '../utils/commercialFlowState.js';
import * as anaUnclassifiedLeadTriage from '../utils/anaUnclassifiedLeadTriage.js';
import type { WebhookPayload } from '../types/webhook.js';

// Execute the complete webhook with isolated IO; unexpected dependencies fail closed.
function loadModule(path: string, dependencies: Record<string, unknown>, logs: unknown[][]) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: Record<string, (...args: any[]) => any> = {};
  runInNewContext(output, {
    exports,
    require: (id: string) => dependencies[id] ?? new Proxy({}, {
      get: (_target, name) => { throw new Error(`Unexpected dependency: ${id}.${String(name)}`); },
    }),
    console: Object.fromEntries(['log', 'warn', 'error'].map(name => [name, (...args: unknown[]) => logs.push(args)])),
  });
  return exports;
}

async function runTurn(text: string, options: {
  blocked?: boolean;
  emergencyBlock?: boolean;
  aiDisabled?: boolean;
  persistenceError?: boolean;
  initialStatus?: string;
  manualOverrides?: boolean;
  aliasRows?: Array<{ enterprise_id: number; alias: string; normalized_alias: string | null }>;
} = {}) {
  const events: string[] = [];
  const logs: unknown[][] = [];
  const inputs: ClassifyLeadConversationInput[] = [];
  const enterprises = [
    { id: 1, name: 'Residencial Evora', slug: 'residencial-evora', status: 'ativo' },
    { id: 2, name: 'Jardim Aurora', slug: 'jardim-aurora', status: 'ativo' },
    { id: 12, name: 'oliva317', slug: 'oliva317', status: 'ativo' },
  ] as EnterpriseRow[];
  const conversation = {
    id: 101, enterprise_id: null as number | null, contact_id: null,
    enterprise_origin_id: null as number | null,
    classification: options.initialStatus ?? 'Novo', lead_temperature: 'frio', handoff: options.initialStatus === 'Handoff',
    commercial_flow_state: (options.manualOverrides
      ? { manualEnterpriseOverride: true, manualTemperatureOverride: true }
      : {}) as Record<string, unknown>,
  };
  const enterpriseRepository = {
    listEnterprises: async () => enterprises,
    getActiveEnterpriseById: async (id: number) => enterprises.find(e => e.id === id),
  };
  const actualRepository = loadModule('../repositories/conversationRepository.ts', {
    '../db/pg.js': {
      query: async (sql: string, params: unknown[]) => {
        const normalized = sql.replace(/\s+/g, ' ').trim();
        if (normalized === 'SELECT * FROM conversations WHERE id = $1') {
          return { rows: [{ ...conversation }] };
        }
        if (/^UPDATE conversations SET enterprise_id = \$1/.test(normalized)) {
          events.push('enterprise');
          conversation.enterprise_id = params[0] as number;
        } else if (/^UPDATE conversations SET enterprise_origin_id =/.test(normalized)) {
          conversation.enterprise_origin_id ??= params[0] as number;
        } else if (/^UPDATE conversations SET lead_temperature = \$1/.test(normalized)) {
          events.push('temperature');
          if (options.persistenceError) throw new Error('simulated persistence error');
          conversation.lead_temperature = params[0] as string;
        } else if (/^UPDATE conversations SET classification = \$1/.test(normalized)) {
          events.push('funnel');
          conversation.classification = params[0] as string;
        } else if (normalized.startsWith('UPDATE conversations SET commercial_flow_state = jsonb_set(')) {
          events.push('audit');
          conversation.commercial_flow_state.lastLeadClassificationAudit = JSON.parse(params[0] as string);
        } else {
          throw new Error(`Unexpected SQL: ${normalized}`);
        }
        return { rows: [{ ...conversation }] };
      },
    },
    './enterpriseRepository.js': enterpriseRepository,
    '../utils/commercialFlowState.js': commercialFlowState,
  }, logs);
  const repository = {
    ...actualRepository,
    findOrCreateConversation: async () => ({ ...conversation }),
    applyInboundUserMessageResets: async () => {},
  };
  const aliases = { ...enterpriseMatch, listEnterpriseAliasRowsForActiveEnterprises: async () => options.aliasRows ?? [] };
  const resolver = loadModule('../services/anaGraph/nodes/resolveEnterprise.ts', {
    '../../../repositories/conversationRepository.js': repository,
    '../../../repositories/enterpriseRepository.js': enterpriseRepository,
    '../../../repositories/enterpriseMatch.js': aliases,
    '../../../utils/anaUnclassifiedLeadTriage.js': anaUnclassifiedLeadTriage,
  }, logs);
  const globalSettings: GlobalAiSettings = {
    provider: 'openai', openaiApiKey: 'test', openaiApiKeyId: null, openaiProjectId: null,
    openaiBaseUrl: null, modelColdLead: 'gpt-4.1-mini', modelHotLead: 'gpt-4.1',
    temperature: 0.1, maxTokens: 700, leadScoreThreshold: 0.75, aiEnabled: true,
  };
  const enterpriseSettings: EnterpriseAiSettings = {
    id: 1, enterpriseId: 1, provider: 'openai', openaiApiKey: null,
    openaiApiKeyId: null, openaiProjectId: null, openaiBaseUrl: null,
    modelColdLead: null, modelHotLead: null, aiEnabled: !options.aiDisabled,
    emergencyBlockEnabled: options.emergencyBlock ?? false, emergencyBlockMessage: null,
    costTrackingEnabled: false, useGlobalDefaults: true,
    lastConnectionTestAt: null, lastConnectionTestStatus: null, lastConnectionTestError: null,
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
  };
  const resolveSettings = (id: number | null, options: { purpose?: AiPurpose } = {}) => __resolveAiSettingsForTest(
    id, globalSettings, id == null ? null : { ...enterpriseSettings, enterpriseId: id }, options
  );
  const classifier = loadModule('../services/leadClassificationService.ts', {
    '../repositories/enterpriseMatch.js': enterpriseMatch,
    './enterpriseAiSettingsService.js': { resolveAiSettingsForEnterprise: async (id: number | null, options: { purpose?: AiPurpose }) => resolveSettings(id, options) },
    './openaiService.js': {
      generateChatCompletion: async () => {
        events.push('provider');
        const hasEnterprise = conversation.enterprise_id != null;
        return { success: true, content: JSON.stringify({
          temperature: hasEnterprise ? 'Morno' : 'Frio',
          temperatureConfidence: 0.95,
          temperatureReason: hasEnterprise ? 'commercial_interest' : 'generic_interest_without_enterprise',
          enterpriseId: conversation.enterprise_id, enterpriseConfidence: 0.95, enterpriseReason: 'explicit_alias',
          funnelStatus: hasEnterprise ? 'Qualificado' : 'Novo',
          funnelConfidence: 0.95,
          mainIntent: 'informacoes_gerais',
          shouldUpdateTemperature: true,
          shouldUpdateEnterprise: false,
          shouldUpdateFunnel: hasEnterprise,
        }) };
      },
    },
  }, logs);
  const classificationService = loadModule('../services/inboundLeadClassification.ts', {
    '../repositories/conversationRepository.js': repository,
    '../repositories/messageRepository.js': { getRecentConversationMessages: async () => [{ role: 'user', content: text }] },
    '../repositories/enterpriseRepository.js': enterpriseRepository,
    '../repositories/enterpriseMatch.js': aliases,
    './leadClassificationService.js': {
      classifyLeadConversation: async (input: ClassifyLeadConversationInput) => {
        events.push('classify');
        inputs.push(input);
        return classifier.classifyLeadConversation(input);
      },
    },
  }, logs);
  const processor = loadModule('../services/webhookProcessor.ts', {
    './inboundLeadClassification.js': classificationService,
    '../repositories/conversationRepository.js': repository,
    '../repositories/enterpriseRepository.js': enterpriseRepository,
    '../repositories/enterpriseMatch.js': aliases,
    './anaGraph/nodes/resolveEnterprise.js': resolver,
    './blockedWhatsappSenders.js': {
      filterBlockedWhatsappSenderMessages: (payload: WebhookPayload) =>
        blockedSenders.filterBlockedWhatsappSenderMessages(payload, {
          NETIV_BLOCKED_WHATSAPP_SENDERS: options.blocked ? '5511000000001' : '',
        }),
    },
    '../repositories/webhookEventRepository.js': { logWebhookEvent: async () => events.push('webhook') },
    '../repositories/whatsappConfigRepository.js': {
      getWhatsAppConfig: async () => ({ metaAccessToken: 'test', whatsappPhoneNumberId: 'test' }),
    },
    '../repositories/messageRepository.js': {
      findMessageByMetaId: async () => null,
      insertMessage: async () => events.push('inbound'),
      getRecentConversationMessages: async () => [{ role: 'user', content: text }],
    },
    '../utils/anaEmergencyHandoff.js': { isAnaEmergencyHandoffEnabled: () => false },
    '../utils/phone.js': { normalizePhoneE164: (phone: string) => phone },
    '../utils/whatsappInboundMessageText.js': inboundText,
    './leadOriginResolver.js': { leadOriginFromMetaWhatsAppMessage: () => null },
    './globalFixedWhatsappReply.js': {
      isGlobalFixedWhatsappReplyEnabled: () => true,
      sendGlobalFixedWhatsappReply: async () => {
        events.push('fixed_reply');
        return true;
      },
    },
    './leadClassificationService.js': {
      classifyLeadConversation: async (input: ClassifyLeadConversationInput) => {
        events.push('classify');
        inputs.push(input);
        return classifier.classifyLeadConversation(input);
      },
    },
  }, logs);
  await processor.processIncomingWebhook({
    object: 'whatsapp_business_account',
    entry: [{ id: 'test', changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: 'test' },
      messages: [{ id: 'wamid.test', from: '5511000000001', type: 'text', text: { body: text } }],
    } }] }],
  });
  return { conversation, events, inputs, logs, repository: actualRepository, classificationService,
    replySettings: resolveSettings(conversation.enterprise_id) };
}

for (const [name, message, enterpriseId] of [
  ['Evora', 'Ola, gostaria de saber mais sobre o Residencial Evora!', 1],
  ['Évora acentuado', 'Olá, gostaria de saber mais sobre o Residencial Évora!', 1],
  ['alias Evora', 'Quero saber mais sobre o Évora', 1],
  ['oliva317', 'Gostaria de mais informacoes sobre o Oliva 317', 12],
  ['outro empreendimento', 'Gostaria de mais informacoes sobre o Jardim Aurora', 2],
] as const) {
  test(`fixed reply: ${name} classifica uma vez e persiste a decisao antes do envio`, async () => {
    const result = await runTurn(message);
    assert.equal(result.inputs.length, 1, 'classifier must run exactly once');
    assert.equal(result.inputs[0].currentEnterpriseId, enterpriseId, 'enterprise must resolve before classification');
    assert.equal(result.conversation.enterprise_id, enterpriseId);
    assert.equal(result.conversation.classification, 'Qualificado');
    assert.equal(result.conversation.lead_temperature, 'morno');
    assert.ok(result.conversation.commercial_flow_state.lastLeadClassificationAudit);
    assert.deepEqual(result.events.filter(e => ['inbound', 'classify', 'temperature', 'audit', 'fixed_reply'].includes(e)),
      ['inbound', 'classify', 'temperature', 'audit', 'fixed_reply']);
  });
}

test('fixed reply: mensagem generica nao associa empreendimento por suposicao', async () => {
  const result = await runTurn('Ola, gostaria de saber mais sobre terrenos');
  assert.equal(result.inputs.length, 1);
  assert.equal(result.inputs[0].currentEnterpriseId, null);
  assert.equal(result.conversation.enterprise_id, null);
  assert.equal(result.conversation.classification, 'Novo');
  assert.equal(result.events.filter(e => e === 'fixed_reply').length, 1);
});

test('fixed reply: alias ambiguo nao associa empreendimento por suposicao', async () => {
  const result = await runTurn('Quero saber mais sobre o Evora', {
    aliasRows: [
      { enterprise_id: 1, alias: 'Evora', normalized_alias: 'evora' },
      { enterprise_id: 2, alias: 'Evora', normalized_alias: 'evora' },
    ],
  });
  assert.equal(result.inputs.length, 1);
  assert.equal(result.inputs[0].currentEnterpriseId, null);
  assert.equal(result.conversation.enterprise_id, null);
  assert.equal(result.conversation.classification, 'Novo');
  assert.equal(result.events.filter(e => e === 'fixed_reply').length, 1);
});

test('blocked sender nao persiste inbound, nao classifica e nao responde', async () => {
  const result = await runTurn('Tenho interesse no Evora', { blocked: true });
  assert.deepEqual(result.events, []);
  assert.equal(result.inputs.length, 0);
});

test('emergency_block bloqueia somente resposta: audita classificacao por IA', async () => {
  const result = await runTurn('Tenho interesse no Oliva 317', { emergencyBlock: true });
  assert.equal(result.inputs.length, 1);
  assert.equal(result.events.includes('provider'), true);
  assert.equal(result.conversation.classification, result.inputs[0].currentFunnelStatus);
  assert.equal(result.conversation.lead_temperature, 'morno');
  assert.equal((result.conversation.commercial_flow_state.lastLeadClassificationAudit as { classifierSource: string }).classifierSource, 'ai');
  assert.ok(result.events.indexOf('audit') < result.events.indexOf('fixed_reply'));
});

test('mesmo enterprise deve aplicar a regra de funil e depois ser no-op', async () => {
  const result = await runTurn('Tenho interesse no Oliva 317', { emergencyBlock: true });
  result.conversation.classification = 'Novo';
  result.events.length = 0;
  await result.repository.setConversationEnterpriseId(101, 12);
  assert.equal(result.conversation.classification, 'Qualificado');
  assert.deepEqual(result.events, ['funnel']);
  await result.repository.setConversationEnterpriseId(101, 12);
  assert.deepEqual(result.events, ['funnel']);
});

for (const status of ['Handoff', 'Carteira']) {
  test(`fixed reply preserva ${status} usando setters reais`, async () => {
    const result = await runTurn('Tenho interesse no Evora', { initialStatus: status });
    assert.equal(result.inputs.length, 1);
    assert.equal(result.conversation.classification, status);
    assert.equal(result.conversation.handoff, status === 'Handoff');
    assert.equal(result.events.filter(e => e === 'fixed_reply').length, 1);
  });
}

test('overrides manuais preservam enterprise e temperatura', async () => {
  const result = await runTurn('Tenho interesse no Oliva 317', { manualOverrides: true });
  assert.equal(result.inputs.length, 1);
  assert.equal(result.conversation.enterprise_id, null);
  assert.equal(result.conversation.lead_temperature, 'frio');
  assert.equal(result.conversation.classification, 'Novo');
  assert.equal(result.inputs[0].manualOverrideFlags.enterprise, true);
  assert.equal(result.inputs[0].manualOverrideFlags.temperature, true);
  assert.equal(result.events.filter(e => e === 'fixed_reply').length, 1);
});

test('erro de persistencia e registrado e fixed reply continua', async () => {
  const result = await runTurn('Tenho interesse no Evora', { persistenceError: true });
  assert.equal(result.inputs.length, 1);
  assert.ok(result.logs.some(log => log[0] === '[LEAD_CLASSIFICATION] classify_or_persist_error'));
  assert.equal(result.events.filter(e => e === 'fixed_reply').length, 1);
  assert.equal(result.events.includes('audit'), false);
});

// Acceptance tests retain the same expectations after wiring the purpose-aware resolver.
for (const scenario of [
  { name: 'ai_enabled=false', options: { aiDisabled: true }, text: 'Tenho interesse no Evora', id: 1, reason: 'ai_disabled' },
  { name: 'emergency_block_enabled=true', options: { emergencyBlock: true }, text: 'Tenho interesse no Oliva 317', id: 12, reason: 'emergency_block' },
  { name: 'ambos bloqueios no Evora', options: { aiDisabled: true, emergencyBlock: true }, text: 'Tenho interesse no Evora', id: 1, reason: 'emergency_block' },
]) {
  test(`regra desejada: ${scenario.name} bloqueia resposta IA mas permite classificar`, async () => {
    const result = await runTurn(scenario.text, scenario.options);
    assert.equal(result.replySettings.blocked, true);
    assert.equal(result.replySettings.reason, scenario.reason);
    assert.equal(result.conversation.enterprise_id, scenario.id);
    assert.equal(result.inputs.length, 1);
    assert.equal(result.events.filter(e => e === 'fixed_reply').length, 1);
    assert.equal(result.events.filter(e => e === 'provider').length, 1, 'classification provider must run despite reply block');
    assert.equal(result.conversation.lead_temperature, 'morno');
    assert.equal(result.conversation.classification, 'Qualificado');
    assert.equal((result.conversation.commercial_flow_state.lastLeadClassificationAudit as { classifierSource: string }).classifierSource, 'ai');
  });
}

test('reexecucao concorrente do mesmo turno nao repete provider ou auditoria', async () => {
  const result = await runTurn('Tenho interesse no Evora');
  await Promise.all([1, 2].map(() => result.classificationService.classifyLeadForInboundText({
    conversation: result.conversation, text: 'Tenho interesse no Evora', inboundMetaMessageId: 'wamid.test',
  })));
  assert.equal(result.events.filter(e => e === 'provider').length, 1);
  assert.equal(result.events.filter(e => e === 'audit').length, 1);
});
