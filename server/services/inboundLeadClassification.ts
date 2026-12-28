import {
  getConversationById, getConversationManualClassificationOverrides, saveLeadClassificationAudit,
  setConversationLeadTemperature, setConversationEnterpriseId, setConversationFunnelStatusAutomatic,
  type ConversationRow,
} from '../repositories/conversationRepository.js';
import { getRecentConversationMessages } from '../repositories/messageRepository.js';
import { listEnterprises } from '../repositories/enterpriseRepository.js';
import { listEnterpriseAliasRowsForActiveEnterprises } from '../repositories/enterpriseMatch.js';
import { classifyLeadConversation } from './leadClassificationService.js';

const pending = new Map<number, Promise<void>>();

// Serialize classification for a conversation; the persisted audit also deduplicates engine fallback.
export async function classifyLeadForInboundText(params: {
  conversation: ConversationRow;
  text: string;
  inboundMetaMessageId?: string | null;
}): Promise<void> {
  const previous = pending.get(params.conversation.id) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(() => classifyAndPersist(params));
  pending.set(params.conversation.id, task);
  try {
    await task;
  } finally {
    if (pending.get(params.conversation.id) === task) pending.delete(params.conversation.id);
  }
}

async function classifyAndPersist(params: {
  conversation: ConversationRow;
  text: string;
  inboundMetaMessageId?: string | null;
}): Promise<void> {
  const { conversation, text } = params;
  try {
    const liveConv = (await getConversationById(conversation.id)) ?? conversation;
    const flow = liveConv.commercial_flow_state as Record<string, unknown> | null;
    const audit = flow?.lastLeadClassificationAudit as { inboundMetaMessageId?: string } | undefined;
    if (params.inboundMetaMessageId && audit?.inboundMetaMessageId === params.inboundMetaMessageId) {
      console.log('[LEAD_CLASSIFICATION]', { conversationId: conversation.id, purpose: 'lead_classification', status: 'already_classified' });
      return;
    }
    const manualOverrides = getConversationManualClassificationOverrides(liveConv.commercial_flow_state);
    const recentMessages = await getRecentConversationMessages(conversation.id, 12);
    const activeEnterprises = await listEnterprises(true);
    const aliasRows =
      activeEnterprises.length > 0
        ? await listEnterpriseAliasRowsForActiveEnterprises(activeEnterprises.map((item) => item.id))
        : [];
    const decision = await classifyLeadConversation({
      conversationId: conversation.id,
      contactId: liveConv.contact_id ?? null,
      latestCustomerMessage: text,
      recentMessages,
      currentTemperature: liveConv.lead_temperature ?? null,
      currentEnterpriseId: liveConv.enterprise_id ?? null,
      currentFunnelStatus: liveConv.classification ?? null,
      availableEnterprises: activeEnterprises,
      enterpriseAliasRows: aliasRows,
      manualOverrideFlags: manualOverrides,
    });

    const oldTemperature = liveConv.lead_temperature ?? null;
    const oldEnterpriseId = liveConv.enterprise_id ?? null;
    const oldFunnelStatus = liveConv.classification ?? null;
    let appliedTemperature = false;
    let appliedEnterprise = false;
    let appliedFunnel = false;

    if (decision.shouldUpdateTemperature) {
      const tempLower = decision.temperature.toLowerCase();
      if (tempLower === 'frio' || tempLower === 'morno' || tempLower === 'quente') {
        const updated = await setConversationLeadTemperature(conversation.id, tempLower);
        appliedTemperature = (updated?.lead_temperature ?? oldTemperature) !== oldTemperature;
      }
    }
    if (decision.shouldUpdateEnterprise && decision.enterpriseId != null) {
      const updated = await setConversationEnterpriseId(conversation.id, decision.enterpriseId);
      appliedEnterprise = (updated?.enterprise_id ?? oldEnterpriseId) !== oldEnterpriseId;
    }
    if (decision.shouldUpdateFunnel && decision.funnelStatus != null) {
      const updated = await setConversationFunnelStatusAutomatic(conversation.id, decision.funnelStatus);
      appliedFunnel = (updated?.classification ?? oldFunnelStatus) !== oldFunnelStatus;
    }

    const updatedAfterClassification = await getConversationById(conversation.id);
    const classificationAudit = {
      inboundMetaMessageId: params.inboundMetaMessageId ?? null,
      purpose: 'lead_classification',
      oldTemperature,
      newTemperature: updatedAfterClassification?.lead_temperature ?? oldTemperature,
      oldEnterpriseId,
      newEnterpriseId: updatedAfterClassification?.enterprise_id ?? oldEnterpriseId,
      oldFunnelStatus,
      newFunnelStatus: updatedAfterClassification?.classification ?? oldFunnelStatus,
      confidence: {
        temperature: decision.temperatureConfidence,
        enterprise: decision.enterpriseConfidence,
        funnel: decision.funnelConfidence,
      },
      reason: {
        temperature: decision.temperatureReason,
        enterprise: decision.enterpriseReason,
        ignored: decision.ignoredReasons,
      },
      applied: {
        temperature: appliedTemperature,
        enterprise: appliedEnterprise,
        funnel: appliedFunnel,
      },
      ignoredReason: decision.ignoredReasons.length > 0 ? decision.ignoredReasons.join(';') : null,
      mainIntent: decision.mainIntent,
      classifierSource: decision.source,
    } as const;
    await saveLeadClassificationAudit(conversation.id, classificationAudit);
    console.log('[LEAD_CLASSIFICATION]', {
      conversationId: conversation.id,
      ...classificationAudit,
      updates: {
        shouldUpdateTemperature: decision.shouldUpdateTemperature,
        shouldUpdateEnterprise: decision.shouldUpdateEnterprise,
        shouldUpdateFunnel: decision.shouldUpdateFunnel,
      },
    });
  } catch (classificationError) {
    console.error('[LEAD_CLASSIFICATION] classify_or_persist_error', {
      conversationId: conversation.id,
      detail:
        classificationError instanceof Error ? classificationError.message : String(classificationError),
    });
  }
}

