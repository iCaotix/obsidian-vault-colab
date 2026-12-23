import { JSDOM } from 'jsdom';

// A DOM for CodeMirror in the environment of Node. The service does not start in
// the jsdom environment of Vitest, because esbuild rejects its Uint8Array.
// Import this file before the modules that use the DOM.

const { window } = new JSDOM('', { pretendToBeVisual: true });
for (const name of [
  'document',
  'Window',
  'MutationObserver',
  'Node',
  'HTMLElement',
  'getSelection',
  'getComputedStyle',
]) {
  Object.defineProperty(globalThis, name, { value: window[name as keyof typeof window], configurable: true });
}
Object.defineProperty(globalThis, 'window', { value: window, configurable: true });
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
