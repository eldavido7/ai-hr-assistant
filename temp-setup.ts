// temp-setup.ts
import 'dotenv/config';
import { setupFullTextIndexes } from './lib/prisma-setup';
import { reindexAllHRDocuments } from './lib/hr-document-index';
import { reindexActiveWhatsAppConversationMemory } from './lib/whatsapp-sessions';

async function setupRAGIndex() {
  await setupFullTextIndexes();
  const documentCount = await reindexAllHRDocuments();
  console.log(`Indexed ${documentCount} existing HR documents`);
  const exchangeCount = await reindexActiveWhatsAppConversationMemory();
  console.log(`Indexed ${exchangeCount} existing WhatsApp conversation exchanges`);
}

setupRAGIndex().catch((error: unknown) => {
  console.error('RAG setup failed:', error);
  process.exitCode = 1;
});