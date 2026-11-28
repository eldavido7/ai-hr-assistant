import { createHash, randomUUID } from 'node:crypto';
import type { ConversationChannel, ConversationSessionStatus } from '@prisma/client';
import { answerHRQuestion } from './rag';
import { db } from './db';
import {
  indexConversationExchange,
  isConversationEndCommand,
  recordConversationAssistantResponse,
  recordOwnedConversationMessage,
} from './conversations';

export type FrontendConversationChannel = Extract<ConversationChannel, 'WEB' | 'MOBILE'>;

export interface OwnedConversationMetadata {
  id: string;
  channel: ConversationChannel;
  status: ConversationSessionStatus;
  summary: string | null;
  createdAt: Date;
  lastActivityAt: Date;
  endedAt: Date | null;
}

function requireOwnerId(authenticatedUserId: string): string {
  const ownerId = authenticatedUserId.trim();
  if (!ownerId) {
    throw new Error('Authenticated user ID is required');
  }
  return ownerId;
}

async function findOwnedConversation(
  authenticatedUserId: string,
  conversationId: string,
  channel: FrontendConversationChannel,
) {
  const ownerId = requireOwnerId(authenticatedUserId);
  const conversation = await db.conversationSession.findFirst({
    where: {
      id: conversationId,
      channel,
      ownerUserId: ownerId,
    },
    select: {
      id: true,
      channel: true,
      status: true,
      summary: true,
      createdAt: true,
      lastActivityAt: true,
      endedAt: true,
    },
  });

  if (!conversation) {
    throw new Error('Conversation not found');
  }

  return conversation;
}

export async function createOwnedConversation(
  authenticatedUserId: string,
  channel: FrontendConversationChannel = 'WEB',
): Promise<OwnedConversationMetadata> {
  const ownerId = requireOwnerId(authenticatedUserId);
  return db.conversationSession.create({
    data: {
      channel,
      channelUserId: `${channel}:${ownerId}:${randomUUID()}`,
      ownerUserId: ownerId,
      inactivityTimeoutMinutes: null,
    },
    select: {
      id: true,
      channel: true,
      status: true,
      summary: true,
      createdAt: true,
      lastActivityAt: true,
      endedAt: true,
    },
  });
}

export const startNewOwnedConversation = createOwnedConversation;

export async function listOwnedConversations(
  authenticatedUserId: string,
  channel: FrontendConversationChannel = 'WEB',
): Promise<OwnedConversationMetadata[]> {
  const ownerId = requireOwnerId(authenticatedUserId);
  return db.conversationSession.findMany({
    where: { channel, ownerUserId: ownerId },
    orderBy: [{ lastActivityAt: 'desc' }, { createdAt: 'desc' }],
    select: {
      id: true,
      channel: true,
      status: true,
      summary: true,
      createdAt: true,
      lastActivityAt: true,
      endedAt: true,
    },
  });
}

export async function getOwnedConversationMetadata(
  authenticatedUserId: string,
  conversationId: string,
  channel: FrontendConversationChannel = 'WEB',
): Promise<OwnedConversationMetadata> {
  return findOwnedConversation(authenticatedUserId, conversationId, channel);
}

export async function resumeOwnedConversation(
  authenticatedUserId: string,
  conversationId: string,
  channel: FrontendConversationChannel = 'WEB',
): Promise<OwnedConversationMetadata> {
  const conversation = await findOwnedConversation(
    authenticatedUserId,
    conversationId,
    channel,
  );
  if (conversation.status !== 'ACTIVE') {
    throw new Error('Conversation is not active; start a new conversation instead');
  }

  return db.conversationSession.update({
    where: { id: conversationId },
    data: { lastActivityAt: new Date() },
    select: {
      id: true,
      channel: true,
      status: true,
      summary: true,
      createdAt: true,
      lastActivityAt: true,
      endedAt: true,
    },
  });
}

export async function getOwnedConversationHistory(
  authenticatedUserId: string,
  conversationId: string,
  channel: FrontendConversationChannel = 'WEB',
) {
  await findOwnedConversation(authenticatedUserId, conversationId, channel);
  const messages = await db.conversationMessage.findMany({
    where: {
      sessionId: conversationId,
      processingStatus: 'COMPLETED',
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      direction: true,
      content: true,
      createdAt: true,
    },
  });

  return messages.map((message) => ({
    id: message.id,
    role: message.direction === 'INBOUND' ? 'user' as const : 'assistant' as const,
    content: message.content,
    createdAt: message.createdAt,
  }));
}

export async function endOwnedConversation(
  authenticatedUserId: string,
  conversationId: string,
  channel: FrontendConversationChannel = 'WEB',
): Promise<OwnedConversationMetadata> {
  const conversation = await findOwnedConversation(
    authenticatedUserId,
    conversationId,
    channel,
  );
  if (conversation.status !== 'ACTIVE') {
    return conversation;
  }

  return db.conversationSession.update({
    where: { id: conversationId },
    data: { status: 'ENDED', endedAt: new Date() },
    select: {
      id: true,
      channel: true,
      status: true,
      summary: true,
      createdAt: true,
      lastActivityAt: true,
      endedAt: true,
    },
  });
}

export async function sendOwnedConversationMessage(
  authenticatedUserId: string,
  conversationId: string,
  idempotencyKey: string,
  content: string,
  channel: FrontendConversationChannel = 'WEB',
): Promise<{
  sessionId: string;
  messageId: string;
  answer: string;
  shouldEscalate: boolean;
  duplicate: boolean;
}> {
  const ownerId = requireOwnerId(authenticatedUserId);
  const trimmedContent = content.trim();
  const trimmedKey = idempotencyKey.trim();
  if (!trimmedContent) {
    throw new Error('Message content is required');
  }
  if (!trimmedKey || trimmedKey.length > 200) {
    throw new Error('A valid idempotency key is required');
  }

  await findOwnedConversation(ownerId, conversationId, channel);
  const ownerHash = createHash('sha256').update(ownerId).digest('hex');
  const providerMessageId = `${channel.toLocaleLowerCase()}:${ownerHash}:${trimmedKey}`;
  const incoming = await recordOwnedConversationMessage(
    channel,
    ownerId,
    conversationId,
    providerMessageId,
    trimmedContent,
  );

  if (incoming.isDuplicate) {
    const previousAnswer = await db.conversationMessage.findUnique({
      where: { inReplyToProviderMessageId: providerMessageId },
      select: { content: true },
    });
    if (!previousAnswer) {
      throw new Error('This message is already being processed');
    }

    await indexConversationExchange(incoming.messageId);
    return {
      sessionId: conversationId,
      messageId: incoming.messageId,
      answer: previousAnswer.content,
      shouldEscalate: false,
      duplicate: true,
    };
  }

  let answer: string;
  let shouldEscalate = false;
  let updatedSummary: string | undefined;

  if (isConversationEndCommand(trimmedContent, channel)) {
    answer = 'Your conversation has ended. Start a new conversation whenever you are ready.';
  } else {
    try {
      const result = await answerHRQuestion(trimmedContent, {
        channel,
        sessionId: conversationId,
        currentMessageId: incoming.messageId,
      });
      answer = result.answer;
      shouldEscalate = result.shouldEscalate;
      updatedSummary = result.updatedSummary;
    } catch (error) {
      console.error('Owned conversation processing failed:', error);
      answer = 'Sorry, I’m having trouble responding right now. Please try again shortly.';
    }
  }

  await recordConversationAssistantResponse(
    providerMessageId,
    answer,
    isConversationEndCommand(trimmedContent, channel),
    updatedSummary,
  );
  await indexConversationExchange(incoming.messageId);

  return {
    sessionId: conversationId,
    messageId: incoming.messageId,
    answer,
    shouldEscalate,
    duplicate: false,
  };
}
