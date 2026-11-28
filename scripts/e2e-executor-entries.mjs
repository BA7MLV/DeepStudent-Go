import { assertRetiredExecutorInBrowser } from './lib/retired-executor-browser.mjs';

// Native QA/edit execution is covered by test-task-executors.mjs and test-node-chat-edit-e2e.mjs.
for (const kind of ['qa', 'artifactEdit']) await assertRetiredExecutorInBrowser(kind, ['resourceCommand', 'authorize', 'commitArtifacts', 'complete']);
