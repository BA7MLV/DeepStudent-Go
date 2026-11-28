import { assertRetiredExecutorInBrowser } from './lib/retired-executor-browser.mjs';

// Active browser chat interactions are covered by e2e-server-chat-interactions.mjs.
await assertRetiredExecutorInBrowser('chat', ['resetConversation', 'deliverInteraction', 'commitArtifacts', 'complete']);
