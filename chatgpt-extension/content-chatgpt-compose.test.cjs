const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, 'content-chatgpt-compose.js'), 'utf8');

function createEnvironment({ withInput = true, pasteHandled = false, resetInputOnChange = false, picker = null } = {}) {
  class FakeFile {
    constructor(parts, name, options = {}) {
      this.name = name;
      this.type = options.type || '';
      this.size = parts.reduce((total, part) => total + (typeof part === 'string' ? part.length : part.byteLength || part.length || 0), 0);
    }
  }
  class FakeInput {
    constructor() {
      this.accept = 'image/*';
      this.multiple = true;
      this.disabled = false;
      this._files = [];
      this.events = [];
    }
    get files() { return this._files; }
    set files(value) { this._files = Array.from(value || []); }
    dispatchEvent(event) {
      this.events.push(event.type);
      if (resetInputOnChange && event.type === 'change') this._files = [];
      return true;
    }
  }
  class FakeDataTransfer {
    constructor() {
      const files = [];
      this.items = { add(file) { files.push(file); } };
      Object.defineProperty(this, 'files', { get: () => files });
    }
  }
  class FakeEvent {
    constructor(type) { this.type = type; }
  }
  class FakeClipboardEvent extends FakeEvent {
    constructor(type, options = {}) {
      super(type);
      this.clipboardData = options.clipboardData;
      this.defaultPrevented = false;
    }
    preventDefault() { this.defaultPrevented = true; }
  }

  const input = new FakeInput();
  const form = {
    textContent: '',
    querySelectorAll(selector) { return withInput && selector === 'input[type="file"]' ? [input] : []; },
  };
  const composer = {
    parentElement: form,
    closest(selector) { return selector === 'form' ? form : null; },
    dispatchEvent(event) {
      if (pasteHandled) event.preventDefault();
      return !event.defaultPrevented;
    },
  };
  const context = {
    console,
    File: FakeFile,
    HTMLInputElement: FakeInput,
    DataTransfer: FakeDataTransfer,
    Event: FakeEvent,
    ClipboardEvent: FakeClipboardEvent,
    Uint8Array,
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
    CSS: { escape: (value) => value },
    InputEvent: FakeEvent,
    window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) },
    document: {
      body: { textContent: '' },
      querySelectorAll: (selector) => selector === 'button[data-plugin-impression-id]' ? picker?.buttons || [] : [],
      createRange: () => ({ selectNodeContents() {}, collapse() {} }),
      execCommand: (_command, _ui, text) => {
        composer.text = (composer.text || '') + text;
        return true;
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'content-chatgpt-compose.js' });
  return { context, composer, input, form };
}

function createBridge(context, composer, waitFor) {
  return context.ChatCmdComposerBridge.create({
    findComposer: () => composer,
    findSendButton: () => composer.sendButton || null,
    findStopButton: () => null,
    setComposerText(composer, text) { composer.text = text; },
    waitFor,
    delay: async () => {},
  });
}

function createPickerHarness({ optionNames = ['Codex Native2'], insertChip = true } = {}) {
  const chip = { remove() {} };
  const form = { requestSubmit() { this.submitted = true; } };
  const button = {
    isConnected: true, disabled: false,
    getAttribute: () => null,
    click() { this.clicked = true; composer.chipInserted = false; },
  };
  const env = createEnvironment({ picker: { buttons: [] } });
  const composer = env.composer;
  Object.assign(composer, {
    text: '',
    closest: () => form,
    focus() {}, blur() {}, dispatchEvent() {},
    setComposerText(text) { this.text = text; },
    querySelector(selector) {
      if (selector.includes('app-mention-display-name') && insertChip && this.chipInserted) return chip;
      return null;
    },
    cloneNode() {
      return { textContent: this.text, innerText: this.text,
        querySelector: () => ({ remove() {} }) };
    },
  });
  const buttons = optionNames.map((name) => ({
    querySelector: () => ({ textContent: name }),
    click() {
      this.clicked = true;
      composer.text = '';
      composer.chipInserted = insertChip;
    },
  }));
  env.context.document.querySelectorAll = (selector) => selector === 'button[data-plugin-impression-id]' ? buttons : [];
  const bridge = createBridge(env.context, env.composer, async (factory, _timeout, message) => {
    const value = factory();
    if (value) return value;
    throw new Error(message);
  });
  return { ...env, bridge, buttons, button, form };
}

const clipboardImage = [{
  name: 'clipboard-image-1.png',
  content: 'iVBORw0KGgo=',
  mimeType: 'image/png',
  encoding: 'base64',
}];

test('file-input attachment succeeds without requiring the image filename in DOM text', async () => {
  const { context, composer, input } = createEnvironment();
  const bridge = createBridge(context, composer, async () => { throw new Error('DOM confirmation should not be required'); });

  await bridge.attachFiles(composer, clipboardImage);

  assert.equal(input.files.length, 1);
  assert.equal(input.files[0].name, 'clipboard-image-1.png');
  assert.equal(input.files[0].type, 'image/png');
  assert.deepEqual(input.events, ['input', 'change']);
});

test('file-input proof survives ChatGPT resetting the picker during change handling', async () => {
  const { context, composer, input } = createEnvironment({ resetInputOnChange: true });
  const bridge = createBridge(context, composer, async () => { throw new Error('DOM confirmation should not be required'); });

  await bridge.attachFiles(composer, clipboardImage);

  assert.equal(input.files.length, 0);
  assert.deepEqual(input.events, ['input', 'change']);
});

test('paste fallback accepts ChatGPT preventing the paste event even when no filename is rendered', async () => {
  const { context, composer } = createEnvironment({ withInput: false, pasteHandled: true });
  const bridge = createBridge(context, composer, async () => { throw new Error('DOM confirmation should not be required'); });

  await bridge.attachFiles(composer, clipboardImage);
});

test('paste fallback can confirm a newly rendered attachment thumbnail without filename text', async () => {
  const { context, composer, form } = createEnvironment({ withInput: false });
  let attachmentNodes = [];
  form.querySelectorAll = (selector) => selector.includes('attachment') || selector.includes('blob:') ? attachmentNodes : [];
  const bridge = createBridge(context, composer, async (factory) => {
    attachmentNodes = [{}];
    const value = factory();
    if (!value) throw new Error('attachment UI was not detected');
    return value;
  });

  await bridge.attachFiles(composer, clipboardImage);
});

test('browser app send selects exact Codex Native2, preserves prompt and verifies chip before Send', async () => {
  const h = createPickerHarness();
  h.composer.sendButton = h.button;
  let sendSawVerifiedState = false;
  h.button.click = () => {
    sendSawVerifiedState = h.composer.chipInserted && h.composer.text.includes('child prompt');
    h.button.clicked = true;
    h.composer.chipInserted = false;
  };
  await h.bridge.submitPrompt('child prompt', { appTarget: { name: 'Codex Native2', prompt: 'child prompt' } });
  assert.equal(h.buttons[0].clicked, true);
  assert.equal(sendSawVerifiedState, true);
  assert.equal(h.button.clicked, true);
});

test('browser app send blocks when exact connector is missing or ambiguous', async (t) => {
  for (const optionNames of [[], ['Codex Native'], ['Codex Native2', 'Codex Native2']]) {
    await t.test(JSON.stringify(optionNames), async () => {
      const h = createPickerHarness({ optionNames });
      h.composer.sendButton = h.button;
      await assert.rejects(h.bridge.submitPrompt('child prompt', {
        appTarget: { name: 'Codex Native2', prompt: 'child prompt' },
      }));
      assert.equal(h.button.clicked, undefined);
      assert.equal(h.form.submitted, undefined);
    });
  }
});

test('browser app send blocks when selected connector chip is missing', async () => {
  const h = createPickerHarness({ insertChip: false });
  h.composer.sendButton = h.button;
  await assert.rejects(h.bridge.submitPrompt('child prompt', {
    appTarget: { name: 'Codex Native2', prompt: 'child prompt' },
  }));
  assert.equal(h.button.clicked, undefined);
  assert.equal(h.form.submitted, undefined);
});
