async function conversationBindings() {
  const stored = await chrome.storage.session.get(null);
  return Object.fromEntries(Object.entries(stored).filter(([key]) => key.startsWith(CONVERSATION_PREFIX)));
}

async function chatGptTabs() {
  return chrome.tabs.query({ url: 'https://chatgpt.com/*' });
}

async function safeTab(tabId) {
  try { return await chrome.tabs.get(tabId); }
  catch { return null; }
}

async function releaseRequest(requestId) {
  await chrome.storage.session.remove(requestKey(requestId));
}

async function sendToChatGpt(tabId, payload, options = {}) {
  if (payload?.type?.startsWith('chatcmd-compact-') && !await contentScriptAlive(tabId, 'chatgpt')) {
    await injectChatGptScripts(tabId);
  }
  if (payload?.type === 'chatcmd-chatgpt-run') {
    try {
      const health = await chrome.tabs.sendMessage(tabId, { type: 'chatcmd-content-alive', kind: 'chatgpt' });
      if (health?.ok && (health.captureProtocol !== 2 || health.renderProtocol !== 1 || !health.captureReady)) {
        throw new Error('The ChatGPT tab has an outdated content script or is missing capture support. Reload extension 0.1.6 and then reload the ChatGPT tab.');
      }
    } catch (error) { if (!isMissingReceiverError(error)) throw error; }
  }
  let lastError;
  let reinjected = false;
  const quiet = options.quiet === true;
  if (!quiet) await logExtension('info', 'background', `Send ${payload?.type || 'message'} to tab ${tabId}.`);
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, payload);
      if (response?.ok) {
        if (!quiet) await logExtension('info', 'background', `Tab ${tabId} responded successfully on attempt ${attempt + 1}.`);
        return response;
      }
      lastError = new Error(response?.error || 'The ChatGPT content script could not complete the request.');
      await logExtension('error', 'content-chatgpt', `Tab ${tabId} received the request but returned an error: ${errorMessage(lastError)}`);
      throw lastError;
    } catch (error) {
      lastError = error;
      if (!isMissingReceiverError(error)) {
        await logExtension('error', 'background', `Tab ${tabId} returned an error: ${errorMessage(error)}`);
        throw error;
      }
      await logExtension('warn', 'background', `No receiver in tab ${tabId}, attempt ${attempt + 1}: ${errorMessage(error)}`);
      if (!reinjected) {
        reinjected = true;
        try {
          await logExtension('info', 'background', `Reinjected the ChatGPT content scripts in tab ${tabId}.`);
          await injectChatGptScripts(tabId);
          await logExtension('info', 'background', `Injected ChatGPT content scripts in tab ${tabId} successfully.`);
          await delay(150);
          continue;
        } catch (injectError) {
          lastError = injectError;
          await logExtension('error', 'background', `Injecteded tab ${tabId} failed: ${errorMessage(injectError)}`);
          throw injectError;
        }
      }
    }
    await delay(300);
  }
  await logExtension('error', 'background', `Could not send to tab ${tabId}: ${errorMessage(lastError)}`);
  throw lastError || new Error('Could not connect to the content script on chatgpt.com.');
}

async function logExtension(level, source, message) {
  const stored = await chrome.storage.local.get(LOG_KEY);
  const logs = Array.isArray(stored[LOG_KEY]) ? stored[LOG_KEY] : [];
  logs.push({ at: new Date().toISOString(), level, source, message: String(message || '') });
  await chrome.storage.local.set({ [LOG_KEY]: logs.slice(-MAX_LOGS) });
}

async function extensionLogs() {
  const stored = await chrome.storage.local.get(LOG_KEY);
  return Array.isArray(stored[LOG_KEY]) ? stored[LOG_KEY] : [];
}

function isMissingReceiverError(error) {
  const message = errorMessage(error).toLowerCase();
  return message.includes('receiving end does not exist') || message.includes('could not establish connection');
}

async function waitForTab(tabId) {
  const current = await chrome.tabs.get(tabId);
  if (current.status === 'complete') return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('ChatGPT took too long to load.')), 20_000);
    const listener = (changedId, info) => { if (changedId === tabId && info.status === 'complete') finish(); };
    const finish = (error) => {
      clearTimeout(timer); chrome.tabs.onUpdated.removeListener(listener);
      if (error) reject(error); else resolve();
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function waitForChatGptReady(tabId) {
  let stableChecks = 0;
  let lastError;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await sendToChatGpt(tabId, { type: 'chatcmd-chatgpt-ready' }, { quiet: true });
      if (response?.composerReady === true && response?.generating !== true && response?.busy !== true) {
        stableChecks += 1;
        if (stableChecks >= 3) return;
      } else {
        stableChecks = 0;
      }
    } catch (error) {
      lastError = error;
      stableChecks = 0;
    }
    await delay(200);
  }
  throw lastError || new Error('The ChatGPT composer is not ready after opening the project page.');
}

async function postJson(baseUrl, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json', 'X-ChatCmdClient': 'chatgpt-extension' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    let message = `ChatCMD local API returned an error ${response.status}.`;
    try { message = (await response.json()).detail || message; } catch { /* non-json error */ }
    throw new Error(message);
  }
  return response.status === 204 ? undefined : response.json();
}

async function getJson(baseUrl, path) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'GET',
    signal: AbortSignal.timeout(10_000),
    headers: { 'X-ChatCmdClient': 'chatgpt-extension' },
  });
  if (!response.ok) {
    let message = `ChatCMD local API returned an error ${response.status}.`;
    try { message = (await response.json()).detail || message; } catch { /* non-json error */ }
    throw new Error(message);
  }
  return response.json();
}

async function bridgeRequestState(requestId, tabId) {
  if (!requestId) return { known: false, running: null, stopRequested: false, hasFinalResponse: false, active: null };
  const context = await requestContext(requestId);
  if (!context?.localBaseUrl || !context?.tabId || context.tabId !== tabId) {
    return { known: false, running: null, stopRequested: false, hasFinalResponse: false, active: null };
  }
  if (context.mode === 'subagent') {
    const state = await subagentHeartbeatState(context);
    const failed = ['failed', 'stopped', 'interrupted', 'timedOut'].includes(state.status);
    return { known: state.status !== 'unavailable', status: state.status, running: state.active === true, stopRequested: failed, hasFinalResponse: state.status === 'completed', active: state.active === true, deadlineAtMs: state.deadlineAtMs };
  }
  const request = await getJson(context.localBaseUrl, `/api/local/chatgpt/requests/${encodeURIComponent(requestId)}`);
  const running = request?.status === 'running';
  const stopRequested = request?.status === 'stop_requested';
  const hasFinalResponse = request?.hasFinalResponse === true;
  return { known: true, status: request?.status, running, stopRequested, hasFinalResponse, active: running && !hasFinalResponse };
}

async function handleProgress(message, tabId) {
  if (!message.requestId) throw new Error('ChatGPT progress is missing a request ID.');
  let context = await requestContext(message.requestId);
  if (!context && message.stage === 'observation' && tabId) {
    const binding = (await conversationBindings())[conversationKey(message.conversationId)];
    if (binding?.tabId === tabId && binding.requestId === message.requestId && binding.localBaseUrl) {
      const request = await getJson(binding.localBaseUrl, `/api/local/chatgpt/requests/${encodeURIComponent(message.requestId)}`);
      if (request?.id === message.requestId && request.conversationId === message.conversationId) {
        context = { tabId, localBaseUrl: binding.localBaseUrl, conversationUrl: request.conversationUrl };
        await chrome.storage.session.set({ [requestKey(message.requestId)]: context });
      }
    }
  }
  if (!context) throw new Error('ChatCMD request context was not found.');
  if (tabId && context.tabId !== tabId) throw new Error('ChatGPT progress came from a mismatched tab.');
  if (message.stage === 'observation') {
    if (!tabId || context.tabId !== tabId) throw new Error('Observation sender does not own this request.');
    if (context.mode === 'subagent') return { accepted: false };
    const tab = await safeTab(tabId);
    if (conversationIdFromUrl(tab?.url || '') !== message.conversationId) throw new Error('Observation conversation changed.');
    return postJson(context.localBaseUrl, `/api/local/chatgpt/bridge/${encodeURIComponent(message.requestId)}/observation`, {
      conversationId: message.conversationId, conversationUrl: message.conversationUrl,
      userMessageId: message.userMessageId, revision: message.revision, messages: message.messages, completed: message.completed === true,
    });
  }
  const identity = await preferredConversationIdentity(context.tabId, message.conversationId, message.conversationUrl);
  if (message.stage === 'retrying') {
    await logExtension('warn', 'recovery', `Retried request ${message.requestId}, attempt ${Number(message.retryCount) || 1}, reason ${message.reason || 'send_ready'}.`);
    return { stage: 'retrying' };
  }
  if (identity.conversationId && context.tabId) {
    await bindConversationTab(identity.conversationId, context.tabId, {
      requestId: message.requestId,
      localBaseUrl: context.localBaseUrl,
      mode: context.mode,
      subagentId: context.subagentId,
      attempt: context.attempt,
    });
  }
  if (context.mode === 'subagent') {
    if (identity.conversationId) await chrome.storage.session.set({ [requestKey(message.requestId)]: { ...context, ...identity } });
    if (message.stage === 'started') {
      await postJson(context.localBaseUrl, `/api/local/subagents/${encodeURIComponent(context.subagentId)}/fallback/started`, {
        attempt: context.attempt,
        conversationId: identity.conversationId,
        conversationUrl: identity.conversationUrl,
      });
      return { stage: 'started' };
    }
    if (message.stage === 'browser-completed' || message.stage === 'result') {
      const status = message.stage === 'browser-completed' ? 'completed' : (message.status || 'failed');
      const result = await postJson(context.localBaseUrl, `/api/local/subagents/${encodeURIComponent(context.subagentId)}/fallback/result`, {
        attempt: context.attempt,
        status,
        conversationId: identity.conversationId,
        conversationUrl: identity.conversationUrl,
        assistantContent: message.assistantContent,
        completionEvidence: message.completionEvidence,
        errorMessage: message.errorMessage,
      });
      const terminal = ['completed', 'failed', 'stopped', 'interrupted', 'timedOut'].includes(result?.status);
      const sameAttempt = result?.attempt === undefined || Number(result.attempt) === Number(context.attempt);
      const acknowledged = sameAttempt && result?.reason !== 'stale_attempt'
        && (result?.accepted === true || terminal);
      if (!acknowledged) {
        return { stage: message.stage, completed: false, browserCompleted: false, hasFinalResponse: false, status: result?.status, reason: result?.reason };
      }
      // Delay closing until the content script receives the acknowledgement. The
      // existing attempt-fenced cleanup must not remove a newer retry's tab.
      setTimeout(() => void closeSubagentRequest(context.subagentId, context.attempt).catch(() => undefined), 100);
      const completed = result?.completed === true || result?.status === 'completed';
      return { stage: message.stage, completed, terminalAcknowledged: true, browserCompleted: completed,
        hasFinalResponse: completed, retryScheduled: result?.retryScheduled === true, status: result?.status,
        reason: result?.reason, completionSource: result?.completionSource };
    }
    throw new Error(`ChatGPT sub-agent progress stage is not supported: ${message.stage || 'missing'}.`);
  }
  if (message.stage === 'started') {
    await postJson(context.localBaseUrl, `/api/local/chatgpt/bridge/${encodeURIComponent(message.requestId)}/started`, {
      conversationId: identity.conversationId, conversationUrl: identity.conversationUrl,
      model: message.model, userText: message.userText,
    });
    if (identity.conversationId && identity.conversationUrl) await forgetRecoveryRequest(message.requestId);
    return { stage: 'started' };
  }
  if (message.stage === 'browser-completed') {
    const result = await postJson(context.localBaseUrl, `/api/local/chatgpt/bridge/${encodeURIComponent(message.requestId)}/browser-completed`, {
      conversationId: identity.conversationId, conversationUrl: identity.conversationUrl,
      assistantContent: message.assistantContent,
    });
    await releaseRequest(message.requestId);
    await forgetRecoveryRequest(message.requestId);
    return { stage: 'browser-completed', browserCompleted: result?.status === 'completed', hasFinalResponse: result?.hasFinalResponse === true };
  }
  if (message.stage === 'result') {
    await postJson(context.localBaseUrl, `/api/local/chatgpt/bridge/${encodeURIComponent(message.requestId)}/result`, {
      status: message.status, conversationId: identity.conversationId,
      conversationUrl: identity.conversationUrl, assistantContent: message.assistantContent,
      errorMessage: message.errorMessage,
    });
    await releaseRequest(message.requestId);
    await forgetRecoveryRequest(message.requestId);
    return { stage: 'result' };
  }
  throw new Error(`ChatGPT progress stage is not supported: ${message.stage || 'missing'}.`);
}

async function requestContext(requestId) {
  const key = requestKey(requestId);
  const value = await chrome.storage.session.get(key);
  return value[key];
}

function requestKey(requestId) { return `${REQUEST_PREFIX}${requestId}`; }
function conversationKey(conversationId) { return `${CONVERSATION_PREFIX}${conversationId}`; }
function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function errorMessage(error) { return error instanceof Error ? error.message : String(error || 'Error ChatGPT bridge.'); }

async function conversationTarget(value) {
  if (!value) return CHATGPT_HOME;
  const url = new URL(value);
  if (url.origin !== 'https://chatgpt.com') throw new Error('The conversation URL is not on chatgpt.com.');
  const conversationId = conversationIdFromUrl(url.href);
  if (conversationId && isProvisionalConversationId(conversationId)) {
    const key = `${CONVERSATION_ALIAS_PREFIX}${conversationId}`;
    const stored = await chrome.storage.local.get(key);
    const aliasUrl = stored[key]?.conversationUrl;
    const aliasId = conversationIdFromUrl(aliasUrl || '');
    if (aliasId && !isProvisionalConversationId(aliasId)) return aliasUrl;
  }
  return url.href;
}

function conversationIdFromUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin !== 'https://chatgpt.com') return null;
    const id = url.pathname.match(/(?:^|\/)c\/([^/?#]+)/)?.[1];
    return id ? decodeURIComponent(id) : null;
  } catch { return null; }
}

function sameConversationUrl(left, right) {
  const leftId = conversationIdFromUrl(left || '');
  const rightId = conversationIdFromUrl(right || '');
  return Boolean(leftId && rightId && leftId === rightId);
}

function normalizeNewConversationUrl(value) {
  if (!value) return CHATGPT_HOME;
  const url = new URL(value);
  if (url.origin !== 'https://chatgpt.com' || !/^\/g\/g-p-[A-Za-z0-9_-]+\/project$/.test(url.pathname) || url.search || url.hash) {
    throw new Error('The ChatGPT project link does not match the expected format: https://chatgpt.com/g/g-p-{ID}/project.');
  }
  return `${url.origin}${url.pathname}`;
}

function isNewConversationUrl(value, target = CHATGPT_HOME) {
  try {
    const url = new URL(value || '');
    const expected = new URL(target || CHATGPT_HOME);
    return url.origin === expected.origin && url.pathname === expected.pathname && !url.search && !url.hash;
  } catch { return false; }
}

function isChatGptUrl(value) {
  try { return new URL(value || '').origin === 'https://chatgpt.com'; }
  catch { return false; }
}

function isProvisionalConversationId(value) {
  return /^(?:WEB:|local-chatgpt:)/i.test(String(value || ''));
}

function localOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('The ChatCMD bridge only allows local HTTP origins.');
  return url.origin;
}
