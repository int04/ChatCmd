const CONTENT_SCRIPT_PLANS = [
  {
    kind: 'chatgpt',
    matches: (url) => url.startsWith('https://chatgpt.com/'),
    files: chrome.runtime.getManifest().content_scripts.find((entry) => entry.matches.includes('https://chatgpt.com/*')).js,
  },
  {
    kind: 'chatcmd',
    matches: (url) => /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//.test(url),
    files: ['content-runtime.js', 'content-chatcmd.js'],
  },
];
const RECOVERY_REQUEST_PREFIX = 'chatcmd-recovery-request:';

async function injectChatGptScripts(tabId) {
  const entries = chrome.runtime.getManifest().content_scripts.filter((entry) => entry.matches.includes('https://chatgpt.com/*'));
  for (const entry of [...entries.filter((item) => item.world === 'MAIN'), ...entries.filter((item) => item.world !== 'MAIN')]) {
    await chrome.scripting.executeScript({ target: { tabId }, world: entry.world || 'ISOLATED', files: entry.js });
  }
}

async function recoverContentScriptsOnStartup() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!tab?.id || !tab.url) continue;
    const plan = CONTENT_SCRIPT_PLANS.find((item) => item.matches(tab.url));
    if (!plan || await contentScriptAlive(tab.id, plan.kind)) continue;
    try {
      if (plan.kind === 'chatgpt') await injectChatGptScripts(tab.id);
      else await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: plan.files });
      await logExtension('info', 'background', `Completed restore content script ${plan.kind} in tab ${tab.id} after the extension was reloaded.`);
    } catch (error) {
      await logExtension('warn', 'background', `Could not restore content script ${plan.kind} in tab ${tab.id}: ${errorMessage(error)}`);
    }
  }
}

async function contentScriptAlive(tabId, kind) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, { type: 'chatcmd-content-alive', kind });
    return response?.ok === true && response.kind === kind
      && (kind !== 'chatgpt' || (response.captureProtocol === 2 && response.compactProtocol === 3 && response.clockProtocol === 1 && response.renderProtocol === 1 && response.captureReady === true));
  } catch {
    return false;
  }
}

async function rememberRecoveryRequest(requestId, context) {
  if (!requestId || !context?.tabId) return;
  await chrome.storage.local.set({ [`${RECOVERY_REQUEST_PREFIX}${requestId}`]: context });
}

async function forgetRecoveryRequest(requestId) {
  if (requestId) await chrome.storage.local.remove(`${RECOVERY_REQUEST_PREFIX}${requestId}`);
}

async function recoveryRequestContext(requestId) {
  const key = `${RECOVERY_REQUEST_PREFIX}${requestId}`;
  const stored = await chrome.storage.local.get(key);
  return stored[key];
}

async function recoverRequestIdentity(message) {
  const localBaseUrl = localOrigin(message.localBaseUrl);
  const requestId = String(message.requestId || '').trim();
  const submitted = normalizeIdentityText(message.submittedContent);
  const marker = `[[CHATCMD-REQUEST:${requestId}]]`;
  if (!requestId || !submitted) throw new Error('Missing data to restore the ChatGPT conversation identity.');

  const durable = await recoveryRequestContext(requestId);
  if (durable?.tabId) {
    const recovered = await recoverIdentityFromTab(durable.tabId, requestId, localBaseUrl);
    if (recovered) return recovered;
  }

  const exact = [];
  const textMatches = [];
  let probed = 0;
  let readable = 0;
  const tabs = await chatGptTabs();
  for (const tab of tabs) {
    if (!tab?.id || !conversationIdFromUrl(tab.url || '')) continue;
    try {
      const probe = await sendToChatGpt(tab.id, { type: 'chatcmd-chatgpt-identity-probe' }, { quiet: true });
      if (!probe?.conversationId || !probe?.conversationUrl) continue;
      probed += 1;
      if (probe.userText) readable += 1;
      const candidate = { tab, probe };
      if (probe.requestId === requestId || probe.requestMarkers?.includes(requestId) || probe.userText?.includes(marker)) exact.push(candidate);
      else if (normalizeIdentityText(probe.userText) === submitted) textMatches.push(candidate);
    } catch { /* unrelated/stale ChatGPT tab */ }
  }
  const matches = exact.length ? exact : textMatches;
  if (matches.length !== 1) {
    const reason = matches.length ? 'ambiguous_match' : 'matching_tab_not_found';
    await logExtension('warn', 'recovery', `Could not restore request ${requestId}: ${reason}; tabs=${tabs.length}; probed=${probed}; readable=${readable}; exact=${exact.length}; text=${textMatches.length}.`);
    return { recovered: false, reason };
  }
  return persistRecoveredIdentity(matches[0].tab, matches[0].probe, requestId, localBaseUrl);
}

async function recoverIdentityFromTab(tabId, requestId, localBaseUrl) {
  const tab = await safeTab(tabId);
  if (!tab?.id || !conversationIdFromUrl(tab.url || '')) return null;
  try {
    const probe = await sendToChatGpt(tab.id, { type: 'chatcmd-chatgpt-identity-probe' }, { quiet: true });
    if (!probe?.conversationId || !probe?.conversationUrl) return null;
    return persistRecoveredIdentity(tab, probe, requestId, localBaseUrl);
  } catch {
    return null;
  }
}

async function persistRecoveredIdentity(tab, probe, requestId, localBaseUrl) {
  await postJson(localBaseUrl, `/api/local/chatgpt/bridge/${encodeURIComponent(requestId)}/identity`, {
    conversationId: probe.conversationId,
    conversationUrl: probe.conversationUrl,
  });
  await chrome.storage.session.set({ [requestKey(requestId)]: { localBaseUrl, tabId: tab.id, conversationUrl: probe.conversationUrl } });
  await bindConversationTab(probe.conversationId, tab.id, { requestId, localBaseUrl });
  await forgetRecoveryRequest(requestId);
  await logExtension('info', 'recovery', `Completed restore request ${requestId} from tab ${tab.id}.`);
  return { recovered: true, tabId: tab.id, tabUrl: probe.conversationUrl };
}

function normalizeIdentityText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

async function resumeObservationRequest(tabId) {
  if (!tabId) return null;
  const tab = await safeTab(tabId);
  const conversationId = conversationIdFromUrl(tab?.url || '');
  if (!conversationId) return null;
  const stored = await chrome.storage.session.get(null);
  const matches = Object.entries(stored).filter(([key, value]) => key.startsWith(REQUEST_PREFIX) && value?.tabId === tabId && value.mode !== 'subagent');
  if (matches.length !== 1) return null;
  const [key, context] = matches[0];
  const request = await getJson(context.localBaseUrl, `/api/local/chatgpt/requests/${encodeURIComponent(key.slice(REQUEST_PREFIX.length))}`);
  return request?.conversationId === conversationId && ['running','completed','stop_requested'].includes(request.status) ? request : null;
}
