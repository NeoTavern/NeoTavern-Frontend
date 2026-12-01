import DOMPurify, { type Config } from 'dompurify';
import hljs from 'highlight.js';
import { Marked, type Token, type TokenizerAndRendererExtension } from 'marked';
import { macroService, type MacroContextData } from '../services/macro-service';
import { applyMarkdownRegexScripts, type RegexApplicationContext } from '../services/regex-scripts';
import type { ChatMediaItem, ChatMessage, RegexScript } from '../types';
import { getMessageTimeStamp } from './commons';
import { scopeHtml } from './style-scoper';

// Comprehensive list of standard HTML tags (HTML5 + common elements)
const STANDARD_HTML_TAGS = new Set([
  // Document metadata
  'html',
  'head',
  'title',
  'base',
  'link',
  'meta',
  'style',
  // Sectioning
  'body',
  'article',
  'section',
  'nav',
  'aside',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hgroup',
  'header',
  'footer',
  'address',
  'main',
  'search',
  // Content grouping
  'p',
  'hr',
  'pre',
  'blockquote',
  'ol',
  'ul',
  'li',
  'dl',
  'dt',
  'dd',
  'figure',
  'figcaption',
  'div',
  // Text-level semantics
  'a',
  'em',
  'strong',
  'small',
  's',
  'cite',
  'q',
  'dfn',
  'abbr',
  'data',
  'time',
  'code',
  'var',
  'samp',
  'kbd',
  'sub',
  'sup',
  'i',
  'b',
  'u',
  'mark',
  'ruby',
  'rt',
  'rp',
  'bdi',
  'bdo',
  'span',
  'br',
  'wbr',
  // Edits
  'ins',
  'del',
  // Embedded content
  'img',
  'iframe',
  'embed',
  'object',
  'param',
  'video',
  'audio',
  'source',
  'track',
  'canvas',
  'map',
  'area',
  'svg',
  'math',
  'portal',
  // Tabular data
  'table',
  'caption',
  'colgroup',
  'col',
  'tbody',
  'thead',
  'tfoot',
  'tr',
  'td',
  'th',
  // Forms
  'form',
  'label',
  'input',
  'button',
  'select',
  'datalist',
  'optgroup',
  'option',
  'textarea',
  'output',
  'progress',
  'meter',
  'fieldset',
  'legend',
  // Interactive elements
  'details',
  'summary',
  'dialog',
  'menu',
  // Web components
  'template',
  'slot',
  // Other
  'script',
  'noscript',
  'picture',

  // Old
  'font',
  'center',
  'strike',
]);

/**
 * Heuristic to check if a string is a self-contained HTML block.
 * This is used to decide whether to parse as Markdown or treat as raw HTML.
 * It helps preserve structure and <style> tags that Markdown might mangle.
 * Only recognizes actual HTML elements to avoid false positives with markdown text.
 * @param text The string to check.
 */
function isHtmlBlock(text: string): boolean {
  const trimmed = text.trim();
  // Regex Breakdown:
  // ^<([a-z][a-z0-9-]*)\b  : Starts with <tagname (word boundary ensures strict match)
  // [\s\S]*                : Any content in between
  // <\/\1>$                : Ends with </tagname> (matching the captured tag name)
  const match = /^<([a-z][a-z0-9-]*)\b[\s\S]*<\/\1>$/i.exec(trimmed);

  if (!match) return false;

  const tagName = match[1].toLowerCase();

  return STANDARD_HTML_TAGS.has(tagName);
}

// --- Markdown & Formatting ---

/** Per-call options the shared renderer reads; set by `formatText` around its synchronous parse. */
let renderState: { ignoredMedia: string[]; streaming: boolean } = { ignoredMedia: [], streaming: false };

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const marked = new Marked({
  async: false,
  gfm: true,
  breaks: true,
  pedantic: false,
});

const renderer = {
  link({ href, title, text }: { href: string; title?: string | null; text: string }): string {
    const titleAttr = title ? ` title="${title}"` : '';
    return `<a href="${href}"${titleAttr} target="_blank" rel="noopener noreferrer">${text}</a>`;
  },
  code({ text, lang }: { text: string; lang?: string }): string {
    if (lang) {
      try {
        const highlighted = hljs.highlight(text, { language: lang, ignoreIllegals: true });
        return `<pre><code class="hljs language-${lang}">${highlighted.value}</code></pre>`;
      } catch {
        console.warn(`Failed to highlight code for language: ${lang}`);
      }
    }
    // Auto-detection runs every grammar over the block, so it waits until the message stops streaming.
    if (renderState.streaming) {
      return `<pre><code class="hljs">${escapeHtml(text)}</code></pre>`;
    }
    try {
      const highlighted = hljs.highlightAuto(text);
      return `<pre><code class="hljs">${highlighted.value}</code></pre>`;
    } catch {
      return `<pre><code>${text}</code></pre>`;
    }
  },
  image({ href, title, text }: { href: string; title?: string | null; text: string }): string {
    if (!href) return text;

    const sanitizer = getSanitizer();
    const sanitizedHref = sanitizer.sanitize(href) as string;
    const isIgnored = renderState.ignoredMedia.includes(sanitizedHref);

    const sanitizedTitle = title ? (sanitizer.sanitize(title) as string) : '';
    const sanitizedText = sanitizer.sanitize(text) as string;
    const ignoredClass = isIgnored ? 'is-ignored' : '';

    return `<img src="${sanitizedHref}" alt="${sanitizedText}" title="${
      sanitizedTitle || sanitizedText
    }" class="message-content-image ${ignoredClass}">`;
  },
};

const createDialogueExtension = (name: string, startChar: string, endChar: string): TokenizerAndRendererExtension => ({
  name,
  level: 'inline',
  start(src: string) {
    return src.indexOf(startChar);
  },
  tokenizer(src: string) {
    const escapedStart = startChar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedEnd = endChar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rule = new RegExp(`^${escapedStart}([^${escapedEnd}]*?)${escapedEnd}`);
    const match = rule.exec(src);
    if (match) {
      return {
        type: name,
        raw: match[0],
        text: match[0],
        tokens: this.lexer.inlineTokens(match[1]),
      };
    }
    return undefined;
  },
  renderer(token) {
    return `<q>${startChar}${this.parser.parseInline(token.tokens || [])}${endChar}</q>`;
  },
});

const dialogue1Extension = createDialogueExtension('dialogue1', '"', '"');
const dialogue2Extension = createDialogueExtension('dialogue2', '❝', '❞');
const dialogue3Extension = createDialogueExtension('dialogue3', '“', '”');

marked.use({
  renderer,
  tokenizer: {
    html(src: string) {
      const match = /^ {0,3}<\/?([a-z][a-z0-9_-]*)(?:\s|\/?>)/i.exec(src);
      if (match && !STANDARD_HTML_TAGS.has(match[1].toLowerCase())) {
        // Marked's html override type only models native HTML tokens, but returning a paragraph here
        // keeps custom wrappers in the Markdown flow so their line breaks and inline formatting survive.
        return this.paragraph(src) as never;
      }
      return false;
    },
    tag(src: string) {
      // Marked 18 only recognizes inline tag names made of letters, digits, and hyphens, so custom
      // wrappers such as <Info_Board> would otherwise be escaped as text before sanitization.
      const match = /^<\/?([a-z][a-z0-9_-]*)(?:\s[^<>]*)?\/?>/i.exec(src);
      if (!match || STANDARD_HTML_TAGS.has(match[1].toLowerCase())) return false;
      return {
        type: 'html',
        raw: match[0],
        text: match[0],
        inLink: this.lexer.state.inLink,
        inRawBlock: this.lexer.state.inRawBlock,
        block: false,
      };
    },
  },
  extensions: [dialogue1Extension, dialogue2Extension, dialogue3Extension],
});

const MEDIA_TAGS = ['img', 'video', 'audio', 'iframe', 'embed', 'object', 'picture', 'source', 'track'];
const PLACEHOLDER_TAG = 'x-style-placeholder';

export type ChatFormattingOptions = {
  regexScripts?: RegexScript[];
  regexContext?: RegexApplicationContext;
  /** The text is still being streamed in: skip work that only pays off once it is complete. */
  streaming?: boolean;
};

// Helper to handle DOMPurify in both Browser and Test (Node/JSDOM) environments
let sanitizerInstance: typeof DOMPurify | null = null;

function getSanitizer(): typeof DOMPurify {
  if (sanitizerInstance) return sanitizerInstance;

  if (typeof DOMPurify === 'function') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sanitizerInstance = (DOMPurify as any)(window);
  } else {
    sanitizerInstance = DOMPurify;
  }
  return sanitizerInstance as typeof DOMPurify;
}

export function formatText(
  text: string,
  forbidExternalMedia: boolean = false,
  ignoredMedia: string[] = [],
  options?: ChatFormattingOptions,
): string {
  if (!text) return '';

  const displayText =
    options?.regexScripts && options.regexContext
      ? applyMarkdownRegexScripts(text, options.regexScripts, options.regexContext)
      : text;

  let rawHtml: string;

  if (isHtmlBlock(displayText)) {
    rawHtml = displayText;
  } else {
    const previousState = renderState;
    renderState = { ignoredMedia, streaming: options?.streaming ?? false };
    try {
      rawHtml = marked.parse(displayText) as string;
    } finally {
      renderState = previousState;
    }
  }

  // Mask <style> tags to prevent DOMPurify from stripping them (e.g. due to @keyframes or other complex CSS)
  // We use a custom placeholder tag to temporarily hold the style content.
  const styleMatches: string[] = [];
  const protectedHtml = rawHtml.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (match) => {
    styleMatches.push(match);
    return `<${PLACEHOLDER_TAG} data-index="${styleMatches.length - 1}"></${PLACEHOLDER_TAG}>`;
  });

  const config: Config = {
    RETURN_DOM: false,
    RETURN_DOM_FRAGMENT: false,
    ADD_TAGS: (tagName) =>
      ['style', 'custom-style', 'q', PLACEHOLDER_TAG].includes(tagName.toLowerCase()) ||
      (/^[a-z][a-z0-9_-]*$/i.test(tagName) && !STANDARD_HTML_TAGS.has(tagName.toLowerCase())),
    ADD_ATTR: ['target', 'class', 'id', 'data-index'],
    FORBID_TAGS: forbidExternalMedia ? MEDIA_TAGS : [],
  };

  const sanitizer = getSanitizer();
  if (!sanitizer || typeof sanitizer.sanitize !== 'function') {
    console.warn('DOMPurify sanitizer not initialized correctly.');
    return rawHtml;
  }

  let sanitizedHtml = sanitizer.sanitize(protectedHtml, config) as string;

  // Restore <style> tags
  sanitizedHtml = sanitizedHtml.replace(
    new RegExp(`<${PLACEHOLDER_TAG} data-index="(\\d+)"><\\/${PLACEHOLDER_TAG}>`, 'gi'),
    (_, index) => {
      const i = parseInt(index, 10);
      return styleMatches[i] || '';
    },
  );

  return scopeHtml(sanitizedHtml);
}

export function getChatHistoryDepth(messages: ChatMessage[], index: number): number | undefined {
  const message = messages[index];
  if (!message || message.is_system) return undefined;

  return messages.slice(index + 1).filter((item) => !item.is_system).length;
}

export function formatMessage(
  message: ChatMessage,
  forbidExternalMedia: boolean = false,
  options?: { regexScripts?: RegexScript[]; depth?: number; text?: string; streaming?: boolean },
): string {
  const textToFormat = options?.text ?? getMessageDisplayText(message);
  const ignored = message.extra.ignored_media ?? [];
  const placement = message.is_system ? 'system' : message.is_user ? 'user' : 'assistant';
  return formatText(textToFormat, forbidExternalMedia, ignored, {
    regexScripts: options?.regexScripts,
    regexContext: { placement, depth: options?.depth },
    streaming: options?.streaming,
  });
}

/** The text a message shows: its display override when set, otherwise its content. */
export function getMessageDisplayText(message: ChatMessage): string {
  return message.extra.display_text || message.mes;
}

/** True when a markdown regex script limits itself by depth, so rendering has to know each message's depth. */
export function regexScriptsUseDepth(scripts: RegexScript[] | undefined): boolean {
  return !!scripts?.some(
    (script) =>
      script.enabled && script.markdownOnly && (script.minDepth !== undefined || script.maxDepth !== undefined),
  );
}

export function formatReasoning(message: ChatMessage, forbidExternalMedia: boolean = false): string {
  if (!message.extra.reasoning) return '';
  const textToFormat = message.extra.reasoning_display_text || message.extra.reasoning;
  const ignored = message.extra.ignored_media ?? [];
  return formatText(textToFormat, forbidExternalMedia, ignored);
}

export function extractMediaFromMarkdown(text: string): ChatMediaItem[] {
  if (isHtmlBlock(text)) {
    return [];
  }

  const tokens = marked.lexer(text);
  const mediaItems: ChatMediaItem[] = [];
  const seenUrls = new Set<string>();

  function walkTokens(tokens: Token[]) {
    for (const token of tokens) {
      if (token.type === 'image' && token.href && !seenUrls.has(token.href)) {
        mediaItems.push({
          source: 'inline',
          type: 'image',
          url: token.href,
          title: token.title ?? token.text,
        });
        seenUrls.add(token.href);
      }
      if ('tokens' in token && token.tokens) {
        walkTokens(token.tokens);
      }
    }
  }

  walkTokens(tokens);
  return mediaItems;
}

/** Writes text into the message's active swipe slot, if that slot exists. */
export function setActiveSwipeText(message: ChatMessage, text: string): void {
  if (message.swipes && typeof message.swipe_id === 'number' && message.swipes[message.swipe_id] !== undefined) {
    message.swipes[message.swipe_id] = text;
  }
}

/** Media items for images returned by the model. */
export function toGeneratedImageMedia(urls: string[]): ChatMediaItem[] {
  return urls.map((url) => ({ source: 'url', type: 'image', url, title: 'Generated Image' }));
}

/**
 * Re-derives inline media from the message text, keeping non-inline media and appending `extraMedia`.
 * Removes `extra.media` when nothing is left.
 */
export function refreshMessageMedia(message: ChatMessage, extraMedia: ChatMediaItem[] = []): void {
  if (!message.extra) message.extra = {};
  const nonInline = message.extra.media?.filter((item) => item.source !== 'inline') ?? [];
  const media = [...nonInline, ...extraMedia, ...extractMediaFromMarkdown(message.mes)];
  if (media.length > 0) message.extra.media = media;
  else delete message.extra.media;
}

// --- Chat Initialization ---

export function getFirstMessage(context: MacroContextData): ChatMessage | null {
  if (!context.characters) {
    return null;
  }
  const firstCharacter = context.activeCharacter || context.characters[0];
  const firstMes = macroService.process(firstCharacter.first_mes || '', context);
  const alternateGreetings = firstCharacter?.data?.alternate_greetings;

  const message: ChatMessage = {
    name: firstCharacter.name || '',
    is_user: false,
    is_system: false,
    send_date: getMessageTimeStamp(),
    mes: firstMes,
    extra: {},
    original_avatar: firstCharacter.avatar,
    swipe_id: 0,
    swipes: firstMes ? [firstMes] : [],
    swipe_info: firstMes ? [{ extra: {}, send_date: getMessageTimeStamp() }] : [],
  };

  const inlineMedia = extractMediaFromMarkdown(firstMes);
  if (inlineMedia.length > 0) {
    message.extra.media = inlineMedia;
  }

  if (Array.isArray(alternateGreetings) && alternateGreetings.length > 0) {
    const swipes = [message.mes, ...alternateGreetings.map((greeting) => macroService.process(greeting, context))];
    if (!message.mes) {
      swipes.shift();
      message.mes = swipes[0] ?? '';
    }
    message.swipe_id = 0;
    message.swipes = swipes.filter(Boolean);
    message.swipe_info = message.swipes.map(() => ({
      send_date: message.send_date,
      extra: {},
    }));
  }

  return message;
}
