(() => {
const AUTO_RETRY_ENABLED = false;
const MAX_AUTO_RETRIES = 2;
const RAW_BUBBLE_STABILITY_MS = 1_200;
const SILENT_RETRY_GRACE_MS = 8_000;
const ERROR_INTERRUPT_GRACE_MS = 2_500;
const COMPLETION_PING_INTERVAL_MS = 1_000;
const INTERRUPTED_PROGRESS_PROMPT = 'My connection was interrupted. Check the status of the previous turn. If it is not complete, continue from its current state and finish the remaining work without repeating completed work. If it is complete, return the final result.';
const {
  assistantNodes, clickStopButton, findSendButton, findStopButton, findThreadError,
  findVisible, isVisible, latestMessageText, normalize,
} = globalThis.ChatCmdConversationDom;
const CONTENT_CONTEXT = globalThis.ChatCmdRuntime.install('chatgpt');
let activeRequest = null;
let reconcileScheduled = false;
const waitForAssistant = globalThis.ChatCmdMonitor.create({
  get activeRequest() { return activeRequest; },
  AUTO_RETRY_ENABLED, MAX_AUTO_RETRIES, RAW_BUBBLE_STABILITY_MS, SILENT_RETRY_GRACE_MS, ERROR_INTERRUPT_GRACE_MS, COMPLETION_PING_INTERVAL_MS, INTERRUPTED_PROGRESS_PROMPT,
  requestState: (...args) => requestState(...args),
  findComposer: (...args) => findComposer(...args),
  reportBrowserCompletion: (...args) => reportBrowserCompletion(...args),
  retryPrompt: (...args) => retryPrompt(...args),
  unknownRequestState: (...args) => unknownRequestState(...args),
  isTerminalRequestState: (...args) => isTerminalRequestState(...args),
  delay: (...args) => delay(...args)
});

void globalThis.ChatCmdRuntime.sendMessage({ type: 'chatcmd-return-binding-status' }, (response) => {
  if (response?.ok && response.enabled) renderReturnToChatCmd(true);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!globalThis.ChatCmdRuntime.current(CONTENT_CONTEXT)) return false;
  if (message?.type === 'chatcmd-content-alive' && message.kind === 'chatgpt') { sendResponse({ ok: true, kind: 'chatgpt', captureProtocol: 2, compactProtocol: globalThis.ChatCmdCompact?.version, clockProtocol: globalThis.ChatCmdCaptureClock?.version, renderProtocol: globalThis.ChatCmdRenderBridge?.version, captureReady: Boolean(globalThis.ChatCmdCaptureClock && globalThis.ChatCmdObserver && globalThis.ChatCmdTranscript && globalThis.ChatCmdNativeCapture) }); return false; }
  if (message?.type === 'chatcmd-chatgpt-run') {
    const composer = findComposer();
    if (!composer || findStopButton() || globalThis.ChatCmdCompact?.busy) {
      sendResponse({ ok: false, error: 'The ChatGPT tab is not ready to receive a new message.' });
      return false;
    }
    if (activeRequest?.id === message.requestId) { sendResponse({ ok: true }); return false; }
    if (activeRequest?.resultReported) { const finished = activeRequest; activeRequest = null; finished.observer?.finish(); }
    if (activeRequest) {
      sendResponse({ ok: false, error: 'This ChatGPT tab is already handling another request.' });
      return false;
    }
    if (document.documentElement?.dataset) document.documentElement.dataset.chatcmdRequestId = message.requestId;
    const owner = activeRequest = { id: message.requestId, stopRequested: false, retryCount: 0, resultReported: false, startedAt: Date.now() };
    void runRequest(message).finally(() => {
      if (activeRequest === owner) { activeRequest = null; owner.observer?.finish(); }
    }).catch((error) => console.warn('[ChatCMD bridge] Request failed:', error));
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'chatcmd-chatgpt-stop') {
    if (!activeRequest || activeRequest.id !== message.requestId) {
      sendResponse({ ok: false, error: 'No active ChatGPT turn was found in this tab.' });
      return false;
    }
    activeRequest.stopRequested = true;
    clickStopButton();
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'chatcmd-chatgpt-ready') {
    const composer = findComposer();
    const generating = Boolean(findStopButton()), busy = Boolean(activeRequest && !activeRequest.resultReported);
    sendResponse({
      ok: true,
      ready: Boolean(composer) && !generating && !busy,
      composerReady: Boolean(composer),
      generating, busy,
    });
    return false;
  }
  if (message?.type === 'chatcmd-return-binding') {
    renderReturnToChatCmd(message.enabled !== false);
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'chatcmd-chatgpt-reconcile') {
    void reconcileActiveRequest(message.requestId)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
    return true;
  }
  if (message?.type === 'chatcmd-chatgpt-identity-probe') {
    const identity = currentConversationIdentity();
    const requestMarkers = [...(document.body?.innerText || '').matchAll(/\[\[CHATCMD-REQUEST:([a-f\d-]{36})\]\]/gi)].map((match) => match[1]);
    sendResponse({ ok: true, requestId: document.documentElement?.dataset?.chatcmdRequestId, requestMarkers, conversationId: identity?.conversationId, conversationUrl: identity?.conversationUrl, userText: globalThis.ChatCmdTranscript?.latestUser()?.content || latestMessageText('user') });
    return false;
  }
  return false;
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') scheduleActiveRequestReconcile();
});
window.addEventListener('focus', scheduleActiveRequestReconcile);

async function runRequest(message) {
  const owner = activeRequest;
  let started = false;
  let conversationId;
  let conversationUrl;
  try {
    const composer = await waitForComposer();
    await selectModel(message.model);
    const assistantCount = assistantNodes().length;
    if (activeRequest !== owner) return;
    if (owner) owner.observer = globalThis.ChatCmdObserver?.create(message.requestId, message.submittedContent, {
      current: () => activeRequest === owner && globalThis.ChatCmdRuntime.current(CONTENT_CONTEXT),
    });
    await attachFiles(composer, message.attachments);
    await submitPrompt(message.submittedContent, message.requestId?.startsWith('subagent:')
      ? { appTarget: { name: 'Codex Native2', prompt: message.submittedContent } } : undefined);
    ({ conversationId, conversationUrl } = await waitForConversationIdentity());
    started = true;
    await progress({
      requestId: message.requestId,
      stage: 'started',
      conversationId,
      conversationUrl,
      model: message.model || 'Auto',
      userText: latestMessageText('user') || message.submittedContent,
    });
    if (requestObservationLost(owner)) return;
    await owner?.observer?.bind();
    const result = await waitForAssistant(assistantCount, message.requestId, message.submittedContent);
    if (requestObservationLost(owner)) return;
    const finalIdentity = currentConversationIdentity();
    if (finalIdentity && !isProvisionalConversationId(finalIdentity.conversationId)) {
      conversationId = finalIdentity.conversationId;
      conversationUrl = finalIdentity.conversationUrl;
    }
    await reportRequestResult({
      requestId: message.requestId,
      status: activeRequest?.id === message.requestId && activeRequest.stopRequested ? 'stopped' : 'completed',
      conversationId,
      conversationUrl: conversationUrl || window.location.href,
      assistantContent: result,
    });
  } catch (error) {
    if (requestObservationLost(owner)) return;
    await reportRequestResult({
      requestId: message.requestId,
      status: activeRequest?.id === message.requestId && activeRequest.stopRequested ? 'stopped' : 'failed',
      conversationId,
      conversationUrl: conversationUrl || (started ? window.location.href : undefined),
      assistantContent: started ? (owner?.observer ? owner.observer.answer : latestMessageText('assistant')) : undefined,
      errorMessage: errorMessage(error),
    });
  }
}

function requestObservationLost(owner) {
  owner?.observer?.scan();
  return activeRequest !== owner || Boolean(owner?.observer && !owner.observer.active);
}

function scheduleActiveRequestReconcile() {
  if (!globalThis.ChatCmdRuntime.current(CONTENT_CONTEXT) || reconcileScheduled || !activeRequest?.id) return;
  reconcileScheduled = true;
  queueMicrotask(() => {
    reconcileScheduled = false;
    if (activeRequest?.id) void reconcileActiveRequest(activeRequest.id).catch(() => undefined);
  });
}

async function reconcileActiveRequest(requestId) {
  if (!activeRequest || activeRequest.id !== requestId) return { reconciled: false, reason: 'active_request_missing' };
  if (activeRequest.resultReported) return { reconciled: true, reason: 'result_already_reported' };
  if (activeRequest.observer) {
    await activeRequest.observer.flush();
    return { reconciled: false, reason: 'browser_observer_active' };
  }
  const state = await requestState(requestId);
  if (!state.known) return { reconciled: false, reason: 'request_state_unknown' };
  if (!state.hasFinalResponse || !isTerminalRequestState(state)) return { reconciled: false, reason: state.active ? 'response_not_final' : 'request_not_active' };
  const assistantContent = latestMessageText('assistant');
  const identity = currentConversationIdentity();
  await reportRequestResult({
    requestId,
    status: activeRequest.stopRequested ? 'stopped' : 'completed',
    conversationId: identity?.conversationId,
    conversationUrl: identity?.conversationUrl || window.location.href,
    assistantContent: assistantContent || undefined,
  });
  return { reconciled: true, reason: assistantContent ? 'final_response_synced' : 'final_response_without_dom_text' };
}

async function reportRequestResult(payload) {
  if (activeRequest?.id !== payload.requestId || requestObservationLost(activeRequest)) return;
  if (activeRequest?.id === payload.requestId) {
    if (activeRequest.resultReported) return;
    await activeRequest.observer?.flush(payload.status === 'completed');
  }
  const reply = await progress({ requestId: payload.requestId, stage: 'result', ...payload });
  if (payload.requestId.startsWith('subagent:') && reply?.completed !== true && reply?.terminalAcknowledged !== true) return false;
  if (activeRequest?.id === payload.requestId) {
    activeRequest.resultReported = true;
    activeRequest.observer?.acknowledgeCompletion?.();
  }
  return true;
}

async function waitForComposer() {
  return waitFor(() => findComposer(), 20_000, composerMissingMessage());
}

function findComposer() {
  const direct = findUsableComposer(document, [
    '#prompt-textarea',
    '[data-testid="prompt-textarea"]',
    'textarea[name="prompt-textarea"]',
    'form textarea',
    'form [role="textbox"]',
    'form .ProseMirror[contenteditable="true"]',
    'form [contenteditable="plaintext-only"]',
    'form [contenteditable="true"]',
    '[role="textbox"][contenteditable="true"]',
    '[contenteditable="plaintext-only"]',
  ]);
  return direct || findComposerNearSendButton();
}

function findComposerNearSendButton() {
  const sendButton = findVisible([
    'button[data-testid="send-button"]',
    'button[aria-label="Send prompt"]',
    'button[aria-label="Send message"]',
    'button[aria-label*="send" i]',
  ]);
  if (!sendButton) return null;

  const scopes = [];
  const form = sendButton.closest('form');
  if (form) scopes.push(form);
  let parent = sendButton.parentElement;
  for (let depth = 0; parent && depth < 6; depth += 1, parent = parent.parentElement) {
    if (!scopes.includes(parent)) scopes.push(parent);
  }

  const genericSelectors = [
    'textarea',
    '[role="textbox"]',
    '.ProseMirror[contenteditable]',
    '[contenteditable="plaintext-only"]',
    '[contenteditable="true"]',
  ];
  for (const scope of scopes) {
    const composer = findUsableComposer(scope, genericSelectors);
    if (composer) return composer;
  }
  return null;
}

function findUsableComposer(root, selectors) {
  for (const selector of selectors) {
    for (const element of root.querySelectorAll(selector)) {
      if (isUsableComposer(element)) return element;
    }
  }
  return null;
}

function isUsableComposer(element) {
  if (!isVisible(element)) return false;
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) return !element.disabled;
  return element.getAttribute('aria-disabled') !== 'true' && element.getAttribute('contenteditable') !== 'false';
}

function composerMissingMessage() {
  const path = `${window.location.pathname}${window.location.search}` || '/';
  return `Could not find the ChatGPT composer on ${path}. Make sure the first ChatGPT tab is on the chat screen and you are signed in.`;
}

async function selectModel(model) {
  const target = String(model || '').trim();
  if (!target || ['auto', 'default', 'mặc định'].includes(target.toLowerCase())) return;
  const button = findModelSwitcherButton();
  if (!button) throw new Error(`ChatGPT is not showing a specific model selector. Choose Auto in the ChatCMD interface.`);
  button.click();
  await delay(250);
  const option = await waitFor(() => {
    const candidates = [...document.querySelectorAll('[role="menuitem"], [role="option"], [data-radix-collection-item]')]
      .filter((item) => isVisible(item) && !item.closest('form[data-type="unified-composer"]'));
    const wanted = normalize(target);
    return candidates.find((item) => normalize(item.textContent).includes(wanted)) || null;
  }, 4_000, `Could not find model “${target}” in the ChatGPT menu.`);
  option.click();
  await delay(200);
}
function findModelSwitcherButton() {
  const selectors = [
    'button[data-testid="model-switcher-dropdown-button"]',
    'button[aria-label*="model" i]',
    'button[id*="model" i]',
  ];
  for (const selector of selectors) {
    for (const button of document.querySelectorAll(selector)) {
      if (isVisible(button) && !button.closest('form[data-type="unified-composer"]')) return button;
    }
  }

  const header = document.querySelector('#page-header');
  if (!header) return null;
  return [...header.querySelectorAll('button[aria-haspopup="menu"]')].find((button) => {
    if (!isVisible(button) || button.closest('form[data-type="unified-composer"]')) return false;
    return looksLikeModelLabel(cleanModelLabel(button.textContent || button.getAttribute('aria-label') || ''));
  }) || null;
}
function looksLikeModelLabel(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  return /^(?:GPT(?:[-\s]?[0-9][\w.-]*)?(?:\s+(?:Pro|Thinking|Instant|Mini))?|o[1-9](?:[-\s][\w.-]+)?)$/i.test(text);
}

function cleanModelLabel(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const stripped = text.replace(/^model\s*[:：-]?\s*/i, '').trim();
  const ignored = ['model', 'models', 'select model', 'choose model', 'chatgpt', 'suy luận', 'vừa', 'current', 'thinking', 'reasoning'];
  if (!stripped || ignored.includes(stripped.toLowerCase())) return '';
  return stripped;
}

function setComposerText(composer, text) {
  composer.focus();
  if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(composer), 'value')?.set;
    if (setter) setter.call(composer, text); else composer.value = text;
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    composer.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  const selection = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(composer);
  selection?.removeAllRanges();
  selection?.addRange(range);
  const inserted = document.execCommand('insertText', false, text);
  selection?.removeAllRanges();
  if (inserted) return;
  composer.replaceChildren();
  const paragraph = document.createElement('p');
  paragraph.textContent = text;
  composer.appendChild(paragraph);
  composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
}

const composerBridge = globalThis.ChatCmdComposerBridge.create({
  findComposer: (...args) => findComposer(...args),
  findSendButton: (...args) => findSendButton(...args),
  findStopButton: (...args) => findStopButton(...args),
  setComposerText: (...args) => setComposerText(...args),
  waitFor: (...args) => waitFor(...args),
  delay: (...args) => delay(...args),
});
const attachFiles = (...args) => composerBridge.attachFiles(...args);
let submitPrompt = (...args) => composerBridge.submitPrompt(...args);
async function waitForConversationIdentity() {
  return waitFor(currentConversationIdentity, 15_000, 'ChatGPT has not created a conversation ID in the URL.');
}

function currentConversationIdentity() {
  const match = window.location.pathname.match(/(?:^|\/)c\/([^/?#]+)/);
  if (!match) return null;
  return {
    conversationId: decodeURIComponent(match[1]),
    conversationUrl: window.location.href,
  };
}

function isProvisionalConversationId(value) {
  return /^(?:WEB:|local-chatgpt:)/i.test(String(value || ''));
}

async function requestState(requestId) {
  try {
    if (!globalThis.ChatCmdRuntime.current(CONTENT_CONTEXT)) return unknownRequestState(); const response = await globalThis.ChatCmdRuntime.sendMessage({ type: 'chatcmd-chatgpt-request-status', requestId });
    if (response?.ok !== true || response.known !== true) return unknownRequestState();
    return {
      known: true, status: response.status,
      running: response.running === true,
      stopRequested: response.stopRequested === true,
      hasFinalResponse: response.hasFinalResponse === true,
      active: response.active === true,
      deadlineAtMs: Number.isFinite(response.deadlineAtMs) ? response.deadlineAtMs : undefined,
    };
  } catch {
    return unknownRequestState();
  }
}

async function reportBrowserCompletion(requestId, assistantContent, completionEvidence) {
  const recorder = activeRequest?.id === requestId ? activeRequest.observer : null;
  if (recorder && !await recorder.flush(true)) return false;
  if (requestId.startsWith('subagent:') && recorder) {
    recorder.scan();
    if (!recorder.active || recorder.answer !== assistantContent
      || recorder.completionEvidence?.assistantMessageId !== completionEvidence?.assistantMessageId) return false;
  }
  if (!globalThis.ChatCmdRuntime.current(CONTENT_CONTEXT)) return false; const identity = currentConversationIdentity();
  try {
    const response = await globalThis.ChatCmdRuntime.sendMessage({
      type: 'chatcmd-chatgpt-progress',
      stage: 'browser-completed',
      requestId,
      completionEvidence,
      conversationId: identity?.conversationId,
      conversationUrl: identity?.conversationUrl || window.location.href,
      assistantContent,
    });
    if (response?.ok !== true || response.browserCompleted !== true || response.hasFinalResponse !== true) return false;
    if (activeRequest?.id === requestId) {
      activeRequest.resultReported = true;
      activeRequest.observer?.acknowledgeCompletion?.();
    }
    return true;
  } catch (error) {
    if (!globalThis.ChatCmdRuntime.invalidated(error)) console.warn('[ChatCMD bridge] Could not confirm the raw bubble with the backend.', error);
    return false;
  }
}

async function retryPrompt(requestId, content, reason, continuesPreviousProgress) {
  await waitForComposer();
  const retryCount = (activeRequest?.retryCount || 0) + 1;
  await submitPrompt(content);
  if (activeRequest?.id === requestId) activeRequest.retryCount = retryCount;
  await progress({ requestId, stage: 'retrying', retryCount, reason, continuesPreviousProgress });
}

function unknownRequestState() { return { known: false, running: null, stopRequested: false, hasFinalResponse: false, active: null }; }
function isTerminalRequestState(state) { return state.known && state.active !== true && (state.hasFinalResponse || (!state.running && !state.stopRequested)); }

async function waitFor(factory, timeoutMs, message) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const value = factory();
    if (value) return value;
    if (activeRequest?.stopRequested) throw new Error('Stopped at the user’s request.');
    await delay(120);
  }
  throw new Error(message);
}

async function progress(payload) {
  if (!globalThis.ChatCmdRuntime.current(CONTENT_CONTEXT)) throw new Error('Extension context invalidated.');
  const result = await globalThis.ChatCmdRuntime.sendMessage({ type: 'chatcmd-chatgpt-progress', ...payload });
  if (!result?.ok) throw new Error(result?.error || 'ChatCMD did not acknowledge browser progress.');
  return result;
}

function renderReturnToChatCmd(enabled) {
  globalThis.ChatCmdConversationUi?.renderReturnToChatCmd(enabled);
}
function delay(ms) { return globalThis.ChatCmdCaptureClock?.sleep(ms) ?? new Promise((resolve) => setTimeout(resolve, ms)); }
function errorMessage(error) { return error instanceof Error ? error.message : String(error || 'An error occurred while operating ChatGPT.'); }

async function adoptObservedRequest(request, user = null) {
  if (activeRequest || !globalThis.ChatCmdRuntime.current(CONTENT_CONTEXT)) return;
  const owner = { id: request.id, stopRequested: request.status === 'stop_requested',
    resultReported: false, retryCount: 0, startedAt: Date.now() };
  activeRequest = owner;
  const currentUser = user || globalThis.ChatCmdTranscript.latestUser();
  owner.observer = globalThis.ChatCmdObserver.create(request.id, request.submittedContent, {
    resumed: globalThis.ChatCmdObserver.matchesCheckpoint(request.id, currentUser),
    user: currentUser, current: () => activeRequest === owner && globalThis.ChatCmdRuntime.current(CONTENT_CONTEXT),
  });
  try {
    document.documentElement.dataset.chatcmdRequestId = request.id;
    await owner.observer?.bind();
    const result = await waitForAssistant(0, request.id, request.submittedContent);
    if (requestObservationLost(owner)) return;
    if (request.status === 'completed' && request.hasFinalResponse) {
      await owner.observer?.flush(true);
      return;
    }
    const identity = currentConversationIdentity();
    await reportRequestResult({ requestId: request.id, status: owner.stopRequested ? 'stopped' : 'completed',
      conversationId: identity?.conversationId, conversationUrl: identity?.conversationUrl, assistantContent: result });
  } catch (error) {
    globalThis.ChatCmdCaptureStatus?.report('error', errorMessage(error));
  } finally {
    owner.observer?.finish();
    if (activeRequest === owner) activeRequest = null;
  }
}
globalThis.ChatCmdController = Object.freeze({
  get active() { return activeRequest; },
  current: () => globalThis.ChatCmdRuntime.current(CONTENT_CONTEXT),
  adopt: adoptObservedRequest,
  findComposer, setComposerText, submitPrompt, selectModel,
  async pauseForCompact() {
    const owner = activeRequest;
    if (owner?.observer) { try { await owner.observer.flush?.(); } catch { /* compact now fences old callbacks */ } owner.observer.stop(); }
    if (activeRequest === owner) activeRequest = null;
  },
});
})();
