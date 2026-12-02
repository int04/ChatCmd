const REQUEST_PREFIX = 'chatcmd-request:';
const CONVERSATION_PREFIX = 'chatcmd-conversation:';
const CONVERSATION_ALIAS_PREFIX = 'chatcmd-conversation-alias:';
const RETURN_TAB_PREFIX = 'chatcmd-return-tab:';
const PREPARED_TAB_PREFIX = 'chatcmd-prepared-tab:';
const SUBAGENT_PREFIX = 'chatcmd-subagent:';
const LOG_KEY = 'chatcmd-extension-logs';
const MAX_LOGS = 200;
const CHATGPT_HOME = 'https://chatgpt.com/';

importScripts('background-io.js', 'background-tabs.js', 'approval-bridge.js', 'background-recovery.js', 'background-capture.js', 'background-clock.js', 'background-subagent-heartbeat.js', 'background-subagent-failure.js', 'compact-protocol.js', 'background-compact-destination.js', 'background-compact.js');
setTimeout(() => void recoverContentScriptsOnStartup(), 200);
void reconcileOpenChatGptIdentities();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  if (message.type === 'chatcmd-approval-state-request') {
    void approvalBridgeState()
      .then((state) => sendResponse({ ok: true, ...state }))
      .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
    return true;
  }
  if (message.type === 'chatcmd-approval-decision') {
    void resolveGlobalApproval(message)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
    return true;
  }
  if (message.type === 'chatcmd-local-command') {
    if (message.localBaseUrl) void configureApprovalBridge(message.localBaseUrl).catch(() => undefined);
    if (typeof message.approvalSoundEnabled === 'boolean') configureApprovalSound(message.approvalSoundEnabled);
    if (message.action === 'ping') {
      void chatGptTabStatus(message.conversationUrl, sender.tab?.id)
        .then((status) => sendResponse({ ok: true, extensionVersion: chrome.runtime.getManifest().version, ...status }))
        .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
      return true;
    }
    if (message.action === 'prepare-tab') {
      void prepareNewConversationTab(sender.tab?.id, message.newConversationUrl)
        .then((tab) => sendResponse({ ok: true, tabId: tab.id, tabUrl: tab.url }))
        .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
      return true;
    }
    if (message.action === 'send') {
      try {
        const localBaseUrl = localOrigin(message.localBaseUrl);
        void startRequest({ ...message, localBaseUrl, sourceTabId: sender.tab?.id }).catch((error) => void reportFailure(message.requestId, localBaseUrl, error));
        sendResponse({ ok: true });
      } catch (error) { sendResponse({ ok: false, error: errorMessage(error) }); }
      return false;
    }
    if (message.action === 'subagent-send') {
      try {
        const localBaseUrl = localOrigin(message.localBaseUrl);
        if (!message.subagentId || !message.childTaskId || !message.submittedContent
          || !Number.isInteger(Number(message.attempt)) || Number(message.attempt) < 1 || Number(message.attempt) > 3) {
          throw new Error('Invalid sub-agent fallback request.');
        }
        // Acknowledge transport admission, not tab readiness or successful child work.
        // Startup can exceed the UI's 5s ACK deadline; report its failures via the API only.
        void startSubagentRequest({ ...message, localBaseUrl })
          .catch((error) => reportSubagentFailure(message.subagentId, message.attempt, localBaseUrl, error));
        sendResponse({ ok: true, accepted: true });
      } catch (error) { sendResponse({ ok: false, error: errorMessage(error) }); }
      return false;
    }
    if (message.action === 'subagent-close') {
      void closeSubagentRequest(message.subagentId)
        .then(() => sendResponse({ ok: true }))
        .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
      return true;
    }
    if (message.action === 'open-tab') {
      void openConversationTab(message.conversationUrl, sender.tab?.id).then(() => sendResponse({ ok: true })).catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
      return true;
    }
    if (message.action === 'focus-tab') {
      void focusConversationTab(message.conversationUrl, sender.tab?.id).then(() => sendResponse({ ok: true })).catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
      return true;
    }
    if (message.action === 'close-tab') {
      void closeConversationTab(message.conversationUrl).then(() => sendResponse({ ok: true })).catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
      return true;
    }
    if (message.action === 'logs') {
      void extensionLogs().then((logs) => sendResponse({ ok: true, logs })).catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
      return true;
    }
    if (message.action === 'clear-logs') {
      void chrome.storage.local.remove(LOG_KEY).then(() => sendResponse({ ok: true })).catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
      return true;
    }
    if (message.action === 'stop') {
      void stopRequest(message).then(() => sendResponse({ ok: true })).catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
      return true;
    }
    if (message.action === 'reconcile') {
      void reconcileRequest(message.requestId)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
      return true;
    }
    if (message.action === 'recover-identity') {
      void recoverRequestIdentity(message)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
      return true;
    }
  }
  if (message.type === 'chatcmd-chatgpt-observation-resume') {
    void resumeObservationRequest(sender.tab?.id).then((request) => sendResponse({ ok: true, request }))
      .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
    return true;
  }
  if (message.type === 'chatcmd-chatgpt-progress') {
    void handleProgress(message, sender.tab?.id).then((result) => sendResponse({ ok: true, ...result })).catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
    return true;
  }
  if (message.type === 'chatcmd-return-to-source') {
    void focusReturnSource(sender.tab?.id).then(() => sendResponse({ ok: true })).catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
    return true;
  }
  if (message.type === 'chatcmd-return-binding-status') {
    void hasReturnSource(sender.tab?.id).then((enabled) => sendResponse({ ok: true, enabled })).catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
    return true;
  }
  if (message.type === 'chatcmd-chatgpt-request-status') {
    void bridgeRequestState(message.requestId, sender.tab?.id)
      .then((state) => sendResponse({ ok: true, ...state }))
      .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
    return true;
  }
  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  setTimeout(() => void handleClosedTab(tabId), 400);
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  void migrateTabBindings(removedTabId, addedTabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url || !isChatGptUrl(changeInfo.url)) return;
  const tabUrl = tab?.url || changeInfo.url;
  void refreshConversationAliases(tabId, tabUrl);
  void syncRequestIdentityFromTab(tabId, tabUrl);
});

async function startRequest(message) {
  if (!message.requestId || !message.submittedContent) throw new Error('Invalid ChatGPT send request.');
  const target = await conversationTarget(message.conversationUrl);
  const tab = message.conversationUrl
    ? await acquireConversationTab(target)
    : await acquireNewConversationTab(message.sourceTabId, message.newConversationUrl);
  await bindReturnSource(tab.id, message.sourceTabId);
  await chrome.storage.session.set({
    [requestKey(message.requestId)]: {
      localBaseUrl: message.localBaseUrl,
      tabId: tab.id,
      conversationUrl: message.conversationUrl || null,
    },
  });
  await rememberRecoveryRequest(message.requestId, { localBaseUrl: message.localBaseUrl, tabId: tab.id, submittedContent: message.submittedContent });
  await sendToChatGpt(tab.id, {
    type: 'chatcmd-chatgpt-run',
    requestId: message.requestId,
    submittedContent: message.submittedContent,
    model: message.model || 'Auto',
    attachments: Array.isArray(message.attachments) ? message.attachments : [],
  });
}

const subagentStarts = new Map();
async function startSubagentRequest(message) {
  const key = message.subagentId;
  const previous = subagentStarts.get(key);
  if (previous?.attempt === message.attempt) return previous.work;
  const work = (async () => {
    if (previous) await previous.work.catch(() => undefined);
    await startSubagentRequestOnce(message);
  })();
  subagentStarts.set(key, { attempt: message.attempt, work });
  try { return await work; } finally {
    if (subagentStarts.get(key)?.work === work) subagentStarts.delete(key);
  }
}

async function startSubagentRequestOnce(message) {
  if (!message.subagentId || !message.childTaskId || !message.submittedContent || !Number.isInteger(Number(message.attempt))) {
    throw new Error('Invalid sub-agent fallback request.');
  }
  const attempt = Number(message.attempt);
  const subagentKey = `${SUBAGENT_PREFIX}${message.subagentId}`;
  const stored = await chrome.storage.session.get(subagentKey);
  const existing = stored[subagentKey];
  if (existing?.attempt === attempt && existing?.tabId && await safeTab(existing.tabId)) return;
  const state = await postJson(message.localBaseUrl, `/api/local/subagents/${encodeURIComponent(message.subagentId)}/fallback/heartbeat`, { attempt });
  if (!state.active || state.status !== 'pending') return;
  if (existing) await closeSubagentRequest(message.subagentId, existing.attempt);

  const target = message.conversationUrl
    ? await conversationTarget(message.conversationUrl)
    : normalizeNewConversationUrl(message.newConversationUrl);
  let createdBySubagent = !message.conversationUrl;
  const tab = message.conversationUrl
    ? await openConversationTab(target, undefined, () => { createdBySubagent = true; })
    : await chrome.tabs.create({ url: target, active: false });
  if (!tab?.id) {
    throw new Error(message.conversationUrl
      ? 'Could not reopen the current ChatGPT conversation for the sub-agent.'
      : 'Could not open a new ChatGPT tab for the sub-agent.');
  }
  const requestId = `subagent:${message.subagentId}:${attempt}`;
  await chrome.storage.session.set({
    [requestKey(requestId)]: {
      mode: 'subagent',
      localBaseUrl: message.localBaseUrl,
      tabId: tab.id,
      subagentId: message.subagentId,
      childTaskId: message.childTaskId,
      attempt,
      conversationUrl: message.conversationUrl ? target : null,
    },
    [subagentKey]: { requestId, tabId: tab.id, attempt, createdBySubagent },
  });
  await waitForTab(tab.id);
  await waitForChatGptReady(tab.id);
  // Loading can outlive stop, claim or retry. Never submit work on a stale startup.
  const current = await postJson(message.localBaseUrl, `/api/local/subagents/${encodeURIComponent(message.subagentId)}/fallback/heartbeat`, { attempt });
  if (!current.active || current.status !== 'pending'
    || (Number.isInteger(current.attempt) && current.attempt !== attempt)) return;
  await sendToChatGpt(tab.id, {
    type: 'chatcmd-chatgpt-run',
    requestId,
    submittedContent: message.submittedContent,
    model: message.model || 'Auto',
  });
}

const subagentClosures = new Map();
async function closeSubagentRequest(subagentId, expectedAttempt) {
  const previous = subagentClosures.get(subagentId) || Promise.resolve();
  const work = previous.catch(() => undefined).then(() => closeSubagentRequestOnce(subagentId, expectedAttempt));
  subagentClosures.set(subagentId, work);
  try { return await work; } finally {
    if (subagentClosures.get(subagentId) === work) subagentClosures.delete(subagentId);
  }
}

async function closeSubagentRequestOnce(subagentId, expectedAttempt) {
  if (!subagentId) return;
  const key = `${SUBAGENT_PREFIX}${subagentId}`;
  const stored = await chrome.storage.session.get(key);
  const binding = stored[key];
  if (!binding || (expectedAttempt !== undefined && Number(binding.attempt) !== Number(expectedAttempt))) return;
  const context = binding.requestId ? await requestContext(binding.requestId) : null;
  const tab = binding.tabId ? await safeTab(binding.tabId) : null;
  const conversationUrl = tab?.url || '';
  const conversationId = conversationIdFromUrl(conversationUrl);
  if (conversationId && context?.mode === 'subagent' && context.localBaseUrl && context.attempt) {
    try {
      await postJson(context.localBaseUrl, `/api/local/subagents/${encodeURIComponent(subagentId)}/fallback/started`, {
        attempt: Number(context.attempt),
        conversationId,
        conversationUrl,
      });
    } catch { /* the MCP claim already owns completion; identity sync is best effort */ }
  }
  if (binding.requestId) await releaseRequest(binding.requestId);
  await chrome.storage.session.remove(key);
  if (tab?.id && binding.createdBySubagent === true) {
    try { await chrome.tabs.remove(tab.id); } catch { /* tab already closed */ }
  }
}

async function reportSubagentFailure(subagentId, attempt, localBaseUrl, error) {
  return settleSubagentStartupFailure(subagentId, attempt, localBaseUrl, error);
}

async function stopRequest(message) {
  localOrigin(message.localBaseUrl);
  if (!message.requestId) throw new Error('Missing request ID for the stop request.');
  const context = await requestContext(message.requestId);
  if (!context?.tabId) throw new Error('Could not find the ChatGPT tab handling this request.');
  await chrome.tabs.sendMessage(context.tabId, { type: 'chatcmd-chatgpt-stop', requestId: message.requestId });
}

async function reconcileRequest(requestId) {
  if (!requestId) throw new Error('Missing request ID for synchronization.');
  const context = await requestContext(requestId);
  if (!context?.tabId) return { reconciled: false, reason: 'request_context_missing' };
  const tab = await safeTab(context.tabId);
  if (!tab?.id) return { reconciled: false, reason: 'chatgpt_tab_missing' };
  const response = await sendToChatGpt(tab.id, {
    type: 'chatcmd-chatgpt-reconcile',
    requestId,
  }, { quiet: true });
  return {
    reconciled: response?.reconciled === true,
    reason: response?.reason,
  };
}

async function reportFailure(requestId, localBaseUrl, error) {
  if (!requestId) return;
  const context = await requestContext(requestId);
  if (context?.mode === 'subagent') {
    await reportSubagentFailure(context.subagentId, context.attempt, context.localBaseUrl || localBaseUrl, error);
    return;
  }
  try {
    await postJson(localBaseUrl, `/api/local/chatgpt/bridge/${encodeURIComponent(requestId)}/result`, {
      status: 'failed',
      errorMessage: errorMessage(error),
    });
  } catch { /* the local app may already be closed */ }
  await releaseRequest(requestId);
  await forgetRecoveryRequest(requestId);
}

async function handleClosedTab(tabId) {
  const stored = await chrome.storage.session.get(null);
  const removals = [];
  const failures = [];
  for (const [key, value] of Object.entries(stored)) {
    if (
      key === `${RETURN_TAB_PREFIX}${tabId}` ||
      key === `${PREPARED_TAB_PREFIX}${tabId}` ||
      (key.startsWith(RETURN_TAB_PREFIX) && value?.sourceTabId === tabId)
    ) {
      removals.push(key);
      continue;
    }
    if (!value || typeof value !== 'object' || value.tabId !== tabId) continue;
    if (key.startsWith(PREPARED_TAB_PREFIX)) removals.push(key);
    if (key.startsWith(CONVERSATION_PREFIX)) removals.push(key);
    if (key.startsWith(SUBAGENT_PREFIX)) removals.push(key);
    if (key.startsWith(REQUEST_PREFIX) && value.localBaseUrl) {
      const requestId = key.slice(REQUEST_PREFIX.length);
      failures.push(reportFailure(requestId, value.localBaseUrl, new Error('The ChatGPT tab linked to this conversation was closed. Reopen the conversation to continue.')));
    }
  }
  if (removals.length) await chrome.storage.session.remove([...new Set(removals)]);
  await Promise.allSettled(failures);
}

async function migrateTabBindings(removedTabId, addedTabId) {
  if (!removedTabId || !addedTabId || removedTabId === addedTabId) return;
  const stored = await chrome.storage.session.get(null);
  const updates = {};
  const removals = [];
  for (const [key, value] of Object.entries(stored)) {
    if (!value || typeof value !== 'object') continue;
    if (key === `${RETURN_TAB_PREFIX}${removedTabId}`) {
      updates[`${RETURN_TAB_PREFIX}${addedTabId}`] = value;
      removals.push(key);
      continue;
    }
    if (key === `${PREPARED_TAB_PREFIX}${removedTabId}`) {
      updates[`${PREPARED_TAB_PREFIX}${addedTabId}`] = value;
      removals.push(key);
      continue;
    }
    let changed = false;
    const next = { ...value };
    if (value.tabId === removedTabId) {
      next.tabId = addedTabId;
      changed = true;
    }
    if (value.sourceTabId === removedTabId) {
      next.sourceTabId = addedTabId;
      changed = true;
    }
    if (changed) updates[key] = next;
  }
  if (Object.keys(updates).length) await chrome.storage.session.set(updates);
  if (removals.length) await chrome.storage.session.remove(removals);
  const tab = await safeTab(addedTabId);
  if (tab?.url) await refreshConversationAliases(addedTabId, tab.url);
  await logExtension('info', 'background', `Chrome replaced tab ${removedTabId} with ${addedTabId}; moved the ChatCMD binding to the new tab.`);
}

async function preferredConversationIdentity(tabId, conversationId, conversationUrl) {
  const tab = tabId ? await safeTab(tabId) : null;
  const liveId = conversationIdFromUrl(tab?.url || '');
  const boundId = conversationId || conversationIdFromUrl(conversationUrl || '');
  if (boundId && !isProvisionalConversationId(boundId) && liveId && liveId !== boundId) {
    return { conversationId, conversationUrl };
  }
  if (liveId && !isProvisionalConversationId(liveId)) return { conversationId: liveId, conversationUrl: tab.url };
  return { conversationId, conversationUrl };
}

async function reconcileOpenChatGptIdentities() {
  try {
    const tabs = await chatGptTabs();
    for (const tab of tabs) {
      if (!tab?.id || !tab.url) continue;
      await refreshConversationAliases(tab.id, tab.url);
      await syncRequestIdentityFromTab(tab.id, tab.url);
    }
  } catch (error) {
    await logExtension('warn', 'background', `Could not restore ChatGPT conversation identity when the extension starts: ${errorMessage(error)}`);
  }
}

async function syncRequestIdentityFromTab(tabId, tabUrl) {
  const liveId = conversationIdFromUrl(tabUrl || '');
  if (!tabId || !liveId || isProvisionalConversationId(liveId)) return;
  const stored = await chrome.storage.session.get(null);
  for (const [key, context] of Object.entries(stored)) {
    if (!key.startsWith(REQUEST_PREFIX) || !context || context.tabId !== tabId || !context.localBaseUrl) continue;
    const boundId = conversationIdFromUrl(context.conversationUrl || '');
    if (boundId && !isProvisionalConversationId(boundId) && boundId !== liveId) continue;
    const requestId = key.slice(REQUEST_PREFIX.length);
    try {
      if (context.mode === 'subagent' && context.subagentId && context.attempt) {
        await postJson(context.localBaseUrl, `/api/local/subagents/${encodeURIComponent(context.subagentId)}/fallback/started`, {
          attempt: Number(context.attempt),
          conversationId: liveId,
          conversationUrl: tabUrl,
        });
      } else {
        await postJson(context.localBaseUrl, `/api/local/chatgpt/bridge/${encodeURIComponent(requestId)}/identity`, {
          conversationId: liveId,
          conversationUrl: tabUrl,
        });
      }
      await logExtension('info', 'background', `Synchronized conversation ID ${liveId} directly from tab ${tabId}.`);
    } catch (error) {
      await logExtension('warn', 'background', `Could not synchronize conversation ID ${liveId} from tab ${tabId}: ${errorMessage(error)}`);
    }
  }
}

async function refreshConversationAliases(tabId, tabUrl) {
  const liveId = conversationIdFromUrl(tabUrl || '');
  if (!tabId || !liveId) return;
  if (isProvisionalConversationId(liveId)) {
    await bindConversationTab(liveId, tabId);
    return;
  }

  const bindings = await conversationBindings();
  const hasRealConflict = Object.entries(bindings).some(([key, binding]) => binding?.tabId === tabId && !isProvisionalConversationId(key.slice(CONVERSATION_PREFIX.length)) && key.slice(CONVERSATION_PREFIX.length) !== liveId);
  if (hasRealConflict) return;
  let metadata = {};
  const staleKeys = [];
  for (const [key, binding] of Object.entries(bindings)) {
    if (!binding || binding.tabId !== tabId) continue;
    const boundId = key.slice(CONVERSATION_PREFIX.length);
    if (boundId === liveId) continue;
    staleKeys.push(key);
    if (!isProvisionalConversationId(boundId)) continue;
    metadata = { ...metadata, ...binding };
    await chrome.storage.local.set({
      [`${CONVERSATION_ALIAS_PREFIX}${boundId}`]: {
        conversationId: liveId,
        conversationUrl: tabUrl,
      },
    });
    if (binding.requestId && binding.localBaseUrl) {
      try {
        if (binding.mode === 'subagent' && binding.subagentId && binding.attempt) {
          await postJson(binding.localBaseUrl, `/api/local/subagents/${encodeURIComponent(binding.subagentId)}/fallback/started`, {
            attempt: Number(binding.attempt),
            conversationId: liveId,
            conversationUrl: tabUrl,
          });
        } else {
          await postJson(binding.localBaseUrl, `/api/local/chatgpt/bridge/${encodeURIComponent(binding.requestId)}/identity`, {
            conversationId: liveId,
            conversationUrl: tabUrl,
          });
        }
        await logExtension('info', 'background', `Promoted conversation ${boundId} to its canonical ID ${liveId}.`);
      } catch (error) {
        await logExtension('warn', 'background', `Could not synchronize the canonical ChatGPT conversation ID ${liveId}: ${errorMessage(error)}`);
      }
    }
  }
  await bindConversationTab(liveId, tabId, metadata);
  if (staleKeys.length) await chrome.storage.session.remove([...new Set(staleKeys)]);
}
