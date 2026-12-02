// The service worker owns the local endpoint and validates the sender's actual tab.
// No task, agent, permission or localBaseUrl supplied by a ChatGPT page is trusted.
const captureCapabilities = new Map();
async function handleNativeTurn(message, sender) {
  const tabId = sender.tab?.id;
  if (!tabId || (sender.frameId !== undefined && sender.frameId !== 0)) throw new Error('Native capture requires the top-level ChatGPT tab.');
  const tab = await safeTab(tabId);
  const id = conversationIdFromUrl(tab?.url || '');
  if (!id || id !== message.conversationId || conversationIdFromUrl(message.conversationUrl || '') !== id) {
    throw new Error('The ChatGPT conversation changed before capture.');
  }
  if (globalThis.ChatCmdCompactProtocol?.parse(message.content)
      || (typeof compactOwnsTab === 'function' && await compactOwnsTab(tabId, id))) return { ignored: true };
  // A delegated browser turn has its own attempt-fenced lifecycle; never adopt it as a native turn.
  if (/^CMDGPT_SUBAGENT_ID=subagent-[a-z\d-]+\s*$/im.test(String(message.content || ''))
      && /^CHATCMD CHILD ROUTE:\s*$/m.test(String(message.content || ''))) return { ignored: true };
  const bindings = await conversationBindings();
  const binding = bindings[conversationKey(id)];
  const localBaseUrl = localOrigin(binding?.localBaseUrl || approvalBaseUrl);
  const marker = String(message.content || '').match(/\[\[CHATCMD-REQUEST:([a-f\d-]{36})\]\]/i)?.[1];
  if (marker) {
    let existing;
    try { existing = await getJson(localBaseUrl, `/api/local/chatgpt/requests/${encodeURIComponent(marker)}`); }
    catch { /* A native message may contain an unrelated marker. */ }
    if (existing?.id === marker && existing.submittedContent?.includes(`[[CHATCMD-REQUEST:${marker}]]`)
      && (!existing.conversationId || existing.conversationId === id || isProvisionalConversationId(existing.conversationId))) {
      // The content script can lose its in-memory owner after a reload. Resume that
      // request instead of enrolling the same browser turn as a second request.
      if (!['running', 'queued', 'completed'].includes(existing.status)) return { ignored: true };
      await chrome.storage.session.set({ [requestKey(marker)]: { tabId, localBaseUrl, conversationUrl: tab.url } });
      await bindConversationTab(id, tabId, { requestId: marker, localBaseUrl });
      return { request: existing, chatCmdTurn: true };
    }
  }
  const last = captureCapabilities.get(localBaseUrl) || 0;
  if (Date.now() - last > 30000) {
    let capabilities;
    try { capabilities = await getJson(localBaseUrl, '/api/local/chatgpt/capture/capabilities'); }
    catch { throw new Error('ChatCMD does not support capture v2 or is offline. Run the latest app version and check the local API address.'); }
    if (capabilities?.provider !== 'chatcmd' || capabilities.captureProtocol !== 2) throw new Error('The ChatCMD capture protocol is incompatible; update the app.');
    captureCapabilities.set(localBaseUrl, Date.now());
  }
  const request = await postJson(localBaseUrl, '/api/local/chatgpt/capture/turns', {
    conversationId: id, conversationUrl: tab.url,
    userMessageId: message.userMessageId, content: message.content,
  });
  if (!request?.id || request.conversationId !== id) throw new Error('Invalid native capture acknowledgement.');
  // A late HTTP result may be retained in SQLite, but cannot claim the tab after navigation.
  if (conversationIdFromUrl((await safeTab(tabId))?.url || '') !== id) throw new Error('ChatGPT tab navigated during capture enrollment.');
  await chrome.storage.session.set({ [requestKey(request.id)]: { tabId, localBaseUrl, conversationUrl: tab.url } });
  await bindConversationTab(id, tabId, { requestId: request.id, localBaseUrl });
  return { request };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'chatcmd-chatgpt-native-turn') {
    void handleNativeTurn(message, sender).then((value) => sendResponse({ ok: true, ...value }))
      .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
    return true;
  }
  if (message?.type === 'chatcmd-capture-diagnostic') {
    if (!sender.tab?.id || !isChatGptUrl(sender.tab.url)) return false;
    if (message.state === 'error') void logExtension('warn', 'capture', String(message.detail || '').slice(0, 500));
    sendResponse({ ok: true });
  }
  return false;
});
