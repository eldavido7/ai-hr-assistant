import { Prisma } from '@prisma/client';
import { db } from './db';
import { getWhatsAppMemoryVectorNamespace } from './hr-document-index';

const SESSION_INACTIVITY_MS = 30 * 60 * 1000;
const MEMORY_INDEX_RETRY_MS = 5 * 60 * 1000;
const MAX_RECENT_SESSION_MESSAGES = 6;
const MAX_SESSION_MESSAGE_CHARS = 500;
const MAX_SESSION_SUMMARY_CHARS = 1200;
const MAX_MEMORY_MESSAGE_CHARS = 800;
const MEMORY_RETRIEVAL_TOP_K = 12;
const MEMORY_RETRIEVAL_LIMIT = 4;
const MEMORY_MIN_SCORE = 0.55;

const END_SESSION_COMMANDS = new Set([
  'bye',
  'goodbye',
  'end',
  'end conversation',
  'end session',
  'start over',
  'restart',
]);

export interface IncomingSessionMessage {
  sessionId: string;
  messageId: string;
  isDuplicate: boolean;
  isEndCommand: boolean;
}

export interface WhatsAppConversationTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
}

export interface WhatsAppConversationContext {
  active: boolean;
  summary: string;
  recent: WhatsAppConversationTurn[];
  recentExchangeIds: string[];
}

export interface HistoricalWhatsAppExchange {
  id: string;
  score: number;
  createdAt: number;
  content: string;
}

function isEndSessionCommand(text: string): boolean {
  const normalized = text.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  return END_SESSION_COMMANDS.has(normalized);
}

export async function recordIncomingWhatsAppMessage(
  userPhone: string,
  providerMessageId: string,
  content: string,
): Promise<IncomingSessionMessage> {
  const now = new Date();
  const endCommand = isEndSessionCommand(content);

  try {
    return await db.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT pg_advisory_xact_lock(hashtext(${userPhone}))
      `;

      const duplicate = await transaction.whatsAppConversationMessage.findUnique({
        where: { providerMessageId },
        select: { id: true, sessionId: true },
      });

      if (duplicate) {
        return {
          sessionId: duplicate.sessionId,
          messageId: duplicate.id,
          isDuplicate: true,
          isEndCommand: endCommand,
        };
      }

      let session = await transaction.whatsAppConversationSession.findFirst({
        where: { userPhone, status: 'ACTIVE' },
        orderBy: { createdAt: 'desc' },
      });

      if (
        session &&
        now.getTime() - session.lastActivityAt.getTime() >= SESSION_INACTIVITY_MS
      ) {
        await transaction.whatsAppConversationSession.update({
          where: { id: session.id },
          data: { status: 'EXPIRED', endedAt: now },
        });
        session = null;
      }

      if (!session) {
        session = await transaction.whatsAppConversationSession.create({
          data: { userPhone, status: 'ACTIVE', createdAt: now, lastActivityAt: now },
        });
      } else {
        session = await transaction.whatsAppConversationSession.update({
          where: { id: session.id },
          data: { lastActivityAt: now },
        });
      }

      const message = await transaction.whatsAppConversationMessage.create({
        data: {
          sessionId: session.id,
          direction: 'INBOUND',
          content,
          providerMessageId,
          processingStatus: 'PROCESSING',
          createdAt: now,
        },
        select: { id: true },
      });

      return {
        sessionId: session.id,
        messageId: message.id,
        isDuplicate: false,
        isEndCommand: endCommand,
      };
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const duplicate = await db.whatsAppConversationMessage.findUnique({
        where: { providerMessageId },
        select: { id: true, sessionId: true },
      });

      if (duplicate) {
        return {
          sessionId: duplicate.sessionId,
          messageId: duplicate.id,
          isDuplicate: true,
          isEndCommand: endCommand,
        };
      }
    }

    throw error;
  }
}

export async function recordWhatsAppAssistantResponse(
  inboundProviderMessageId: string,
  response: string,
  endSession: boolean,
  updatedSummary?: string,
): Promise<void> {
  await db.$transaction(async (transaction) => {
    const inboundMessage = await transaction.whatsAppConversationMessage.findUnique({
      where: { providerMessageId: inboundProviderMessageId },
      select: { id: true, sessionId: true },
    });

    if (!inboundMessage) {
      throw new Error(`No stored WhatsApp message found for ${inboundProviderMessageId}`);
    }

    const now = new Date();
    await transaction.whatsAppConversationMessage.upsert({
      where: { inReplyToProviderMessageId: inboundProviderMessageId },
      update: {},
      create: {
        sessionId: inboundMessage.sessionId,
        direction: 'OUTBOUND',
        content: response,
        inReplyToProviderMessageId: inboundProviderMessageId,
        processingStatus: 'COMPLETED',
        createdAt: now,
      },
    });

    await transaction.whatsAppConversationMessage.update({
      where: { id: inboundMessage.id },
      data: { processingStatus: 'COMPLETED' },
    });

    if (endSession) {
      await transaction.whatsAppConversationSession.update({
        where: { id: inboundMessage.sessionId },
        data: { status: 'ENDED', endedAt: now, lastActivityAt: now },
      });
    } else if (updatedSummary !== undefined) {
      const [session, latestInbound] = await Promise.all([
        transaction.whatsAppConversationSession.findUnique({
          where: { id: inboundMessage.sessionId },
          select: { status: true },
        }),
        transaction.whatsAppConversationMessage.findFirst({
          where: {
            sessionId: inboundMessage.sessionId,
            direction: 'INBOUND',
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true },
        }),
      ]);

      if (
        session?.status === 'ACTIVE' &&
        latestInbound?.id === inboundMessage.id
      ) {
        await transaction.whatsAppConversationSession.update({
          where: { id: inboundMessage.sessionId },
          data: { summary: updatedSummary.slice(0, MAX_SESSION_SUMMARY_CHARS) },
        });
      }
    }
  });
}

export async function getWhatsAppConversationContext(
  sessionId: string,
  currentMessageId: string,
): Promise<WhatsAppConversationContext> {
  const session = await db.whatsAppConversationSession.findFirst({
    where: { id: sessionId, status: 'ACTIVE' },
    select: { summary: true },
  });

  if (!session) {
    return { active: false, summary: '', recent: [], recentExchangeIds: [] };
  }

  const messages = await db.whatsAppConversationMessage.findMany({
    where: {
      sessionId,
      id: { not: currentMessageId },
      session: { is: { id: sessionId, status: 'ACTIVE' } },
      OR: [
        { processingStatus: 'COMPLETED' },
        { direction: 'OUTBOUND', processingStatus: null },
      ],
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: MAX_RECENT_SESSION_MESSAGES,
    select: { id: true, direction: true, content: true },
  });

  const recent = messages.reverse().map(
      (message): WhatsAppConversationTurn => ({
        id: message.id,
        role: message.direction === 'INBOUND' ? 'user' : 'assistant',
        content:
          message.content.length > MAX_SESSION_MESSAGE_CHARS
            ? `${message.content.slice(0, MAX_SESSION_MESSAGE_CHARS - 3)}...`
            : message.content,
      }),
    );

  return {
    active: true,
    summary: session.summary ?? '',
    recent,
    recentExchangeIds: messages
      .filter((message) => message.direction === 'INBOUND')
      .map((message) => message.id),
  };
}

export async function retrieveRelevantWhatsAppExchanges(
  sessionId: string,
  query: string,
  excludedExchangeIds: string[],
): Promise<HistoricalWhatsAppExchange[]> {
  if (!query.trim()) {
    return [];
  }

  if (!/^[a-z0-9]+$/.test(sessionId)) {
    throw new Error('Invalid WhatsApp session ID for memory retrieval');
  }

  const matches = await getWhatsAppMemoryVectorNamespace().query({
    data: query,
    topK: MEMORY_RETRIEVAL_TOP_K,
    filter: `sessionId = '${sessionId}'`,
    includeMetadata: true,
    includeData: true,
  });
  const excludedIds = new Set(excludedExchangeIds);

  const relevantExchanges = matches
    .filter((match) => {
      const metadata = match.metadata;
      return (
        typeof metadata?.sessionId === 'string' &&
        metadata.sessionId === sessionId &&
        typeof metadata.exchangeId === 'string' &&
        !excludedIds.has(metadata.exchangeId) &&
        match.score >= MEMORY_MIN_SCORE &&
        typeof match.data === 'string'
      );
    })
    .flatMap((match) => {
      const metadata = match.metadata;
      if (
        typeof metadata?.exchangeId !== 'string' ||
        typeof match.data !== 'string'
      ) {
        return [];
      }

      return [{
        id: metadata.exchangeId,
        score: match.score,
        createdAt: typeof metadata.createdAt === 'number' ? metadata.createdAt : 0,
        content: match.data,
      }];
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, MEMORY_RETRIEVAL_LIMIT);

  return relevantExchanges.sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );
}

export async function indexWhatsAppConversationExchange(
  inboundMessageId: string,
): Promise<boolean> {
  const now = new Date();
  const retryBefore = new Date(now.getTime() - MEMORY_INDEX_RETRY_MS);
  const claim = await db.whatsAppConversationMessage.updateMany({
    where: {
      id: inboundMessageId,
      direction: 'INBOUND',
      processingStatus: 'COMPLETED',
      memoryIndexedAt: null,
      OR: [{ memoryIndexingAt: null }, { memoryIndexingAt: { lt: retryBefore } }],
    },
    data: { memoryIndexingAt: now },
  });

  if (claim.count === 0) {
    return false;
  }

  try {
    const inbound = await db.whatsAppConversationMessage.findUnique({
      where: { id: inboundMessageId },
      select: {
        id: true,
        content: true,
        providerMessageId: true,
        createdAt: true,
        sessionId: true,
        session: { select: { status: true } },
      },
    });

    if (!inbound || !inbound.providerMessageId || inbound.session.status !== 'ACTIVE') {
      await db.whatsAppConversationMessage.updateMany({
        where: { id: inboundMessageId, memoryIndexingAt: now },
        data: { memoryIndexingAt: null },
      });
      return false;
    }

    const assistant = await db.whatsAppConversationMessage.findUnique({
      where: { inReplyToProviderMessageId: inbound.providerMessageId },
      select: { content: true },
    });

    if (!assistant) {
      await db.whatsAppConversationMessage.updateMany({
        where: { id: inboundMessageId, memoryIndexingAt: now },
        data: { memoryIndexingAt: null },
      });
      return false;
    }

    await getWhatsAppMemoryVectorNamespace().upsert({
      id: `waexchange-${inbound.id}`,
      data: `User: ${inbound.content.slice(0, MAX_MEMORY_MESSAGE_CHARS)}\nAssistant: ${assistant.content.slice(0, MAX_MEMORY_MESSAGE_CHARS)}`,
      metadata: {
        sessionId: inbound.sessionId,
        exchangeId: inbound.id,
        createdAt: inbound.createdAt.getTime(),
      },
    });

    await db.whatsAppConversationMessage.updateMany({
      where: { id: inboundMessageId, memoryIndexingAt: now },
      data: { memoryIndexedAt: new Date(), memoryIndexingAt: null },
    });
    return true;
  } catch (error) {
    await db.whatsAppConversationMessage.updateMany({
      where: { id: inboundMessageId, memoryIndexingAt: now },
      data: { memoryIndexingAt: null },
    });
    throw error;
  }
}

export async function reindexActiveWhatsAppConversationMemory(): Promise<number> {
  const pendingMessages = await db.whatsAppConversationMessage.findMany({
    where: {
      direction: 'INBOUND',
      processingStatus: 'COMPLETED',
      memoryIndexedAt: null,
      OR: [
        { memoryIndexingAt: null },
        { memoryIndexingAt: { lt: new Date(Date.now() - MEMORY_INDEX_RETRY_MS) } },
      ],
      session: { status: 'ACTIVE' },
    },
    orderBy: { createdAt: 'asc' },
    take: 500,
    select: { id: true },
  });

  let indexedCount = 0;
  for (const message of pendingMessages) {
    if (await indexWhatsAppConversationExchange(message.id)) {
      indexedCount += 1;
    }
  }

  return indexedCount;
}
