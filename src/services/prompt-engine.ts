import { defaultSamplerSettings } from '../constants';
import type {
  ApiAssistantMessage,
  ApiChatContentPart,
  ApiChatMessage,
  ApiToolMessage,
  Character,
  ChatMessage,
  ChatMetadata,
  MediaHydrationContext,
  Persona,
  ProcessedWorldInfo,
  Prompt,
  PromptBuilderOptions,
  PromptInjectionAcknowledgementId,
  SamplerSettings,
  StructuredResponseOptions,
  StructuredResponsePrompted,
  Tokenizer,
  WorldInfoBook,
  WorldInfoSettings,
} from '../types';
import { eventEmitter } from '../utils/event-emitter';
import { countTokens } from '../utils/token-count';
import { compressImage, getImageTokenCost, getMediaDurationFromDataURL, isDataURL } from '../utils/media';
import { normalizeSamplerSettings } from '../utils/sampler-settings';
import { buildStructuredResponseSystemPrompt } from '../utils/structured-response';
import { macroService, type MacroEvaluationSession } from './macro-service';
import { applyPromptRegexScripts } from './regex-scripts';
import { WorldInfoProcessor } from './world-info';

const supportedPromptRoles = new Set(['system', 'user', 'assistant']);
/** History messages prepared and token-counted together. Past the budget cutoff at most this many are counted unused. */
const HISTORY_TOKEN_COUNT_CHUNK = 32;
const promptRolePriority: Record<'user' | 'assistant' | 'system', number> = {
  user: 0,
  assistant: 1,
  system: 2,
};

function validatePromptDefinition(prompt: Prompt): void {
  if (prompt.role !== undefined && !supportedPromptRoles.has(prompt.role)) {
    throw new Error(`Unsupported role for prompt "${prompt.identifier}": ${String(prompt.role)}`);
  }

  if (
    prompt.injection_position !== undefined &&
    prompt.injection_position !== 'relative' &&
    prompt.injection_position !== 'in-chat'
  ) {
    throw new Error(
      `Unsupported injection position for prompt "${prompt.identifier}": ${String(prompt.injection_position)}`,
    );
  }

  if (
    prompt.injection_depth !== undefined &&
    (!Number.isFinite(prompt.injection_depth) ||
      !Number.isInteger(prompt.injection_depth) ||
      prompt.injection_depth < 0)
  ) {
    throw new Error(`Invalid injection depth for prompt "${prompt.identifier}": ${String(prompt.injection_depth)}`);
  }

  if (prompt.injection_order !== undefined && !Number.isFinite(prompt.injection_order)) {
    throw new Error(`Invalid injection order for prompt "${prompt.identifier}": ${String(prompt.injection_order)}`);
  }
}

export class PromptBuilder {
  public characters: Character[];
  public group?: Character[];
  public character?: Character;
  public chatMetadata?: ChatMetadata;
  public chatHistory: ChatMessage[];
  public samplerSettings: SamplerSettings;
  public persona: Persona;
  public maxContext: number;
  public tokenizer: Tokenizer;
  public processedWorldInfo: ProcessedWorldInfo | null = null;
  public worldInfo: WorldInfoSettings;
  public books: WorldInfoBook[];
  public generationId: string;
  public mediaTokenCost = 0;
  public mediaContext: MediaHydrationContext;
  public structuredResponse?: StructuredResponseOptions;
  public promptInjections: PromptBuilderOptions['promptInjections'];
  public includedPromptInjectionIds: PromptInjectionAcknowledgementId[] = [];
  public macroVariablesChanged = false;

  private macroSession?: MacroEvaluationSession;
  private builtMessages: ApiChatMessage[] | null = null;

  private static convertApiMessagesToChatMessages(apiMessages: ApiChatMessage[]): ChatMessage[] {
    return apiMessages.map((m) => ({
      extra: {},
      is_user: m.role === 'user',
      is_system: m.role === 'system' || m.role === 'tool',
      mes: m.content === null ? '' : typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      name: m.name,
      send_date: new Date().toISOString(),
      swipe_id: 0,
      swipe_info: [],
      swipes: [],
      original_avatar: '',
    }));
  }

  constructor({
    characters,
    group,
    chatHistory,
    samplerSettings,
    persona,
    tokenizer,
    chatMetadata,
    worldInfo,
    books,
    generationId,
    mediaContext,
    structuredResponse,
    promptInjections,
    macroEvaluation,
    macroRandom,
  }: PromptBuilderOptions) {
    this.characters = characters;
    this.group = group;
    this.character = characters.length > 0 ? characters[0] : undefined;
    this.chatMetadata = chatMetadata;
    this.chatHistory =
      Array.isArray(chatHistory) && chatHistory.length > 0 && 'role' in chatHistory[0]
        ? PromptBuilder.convertApiMessagesToChatMessages(chatHistory as ApiChatMessage[])
        : (chatHistory as ChatMessage[]);
    this.samplerSettings = normalizeSamplerSettings(samplerSettings);
    this.persona = persona;
    this.tokenizer = tokenizer;
    this.worldInfo = worldInfo;
    this.books = books;
    this.generationId = generationId;
    this.mediaContext = mediaContext;
    this.structuredResponse = structuredResponse;
    this.promptInjections = promptInjections;
    this.macroEvaluation = macroEvaluation;
    this.macroRandom = macroRandom;

    this.maxContext = this.samplerSettings.max_context ?? defaultSamplerSettings.max_context;
  }

  private readonly macroEvaluation?: 'commit' | 'preview';
  private readonly macroRandom?: () => number;

  /**
   * Helper to process a specific field for all characters in the context.
   * Replaces macros using each character as the specific 'activeCharacter' context.
   */
  private getProcessedContent(fieldGetter: (char?: Character) => string | undefined): string {
    // If multiple characters are in context, process all of them
    if (this.characters.length > 1) {
      return this.characters
        .map((c) => {
          const raw = fieldGetter(c);
          if (!raw) return null;
          return this.macroSession!.evaluate(raw, { activeCharacter: c });
        })
        .filter(Boolean)
        .join('\n');
    }

    // Single character case (Including Group Chat SWAP mode where characters.length === 1)
    const raw = fieldGetter(this.character) || '';
    if (!raw) return '';
    return this.macroSession!.evaluate(raw);
  }

  /** The API messages for one chat message: the user or assistant message, then its tool results. */
  private _toApiMessages(msg: ChatMessage, processedContent: string | ApiChatContentPart[]): ApiChatMessage[] {
    if (msg.is_user) {
      return [{ role: 'user', content: processedContent, name: msg.name }];
    }

    // This is an assistant message. It might have text, tool calls, or both.
    const toolInvocations = msg.extra.tool_invocations;
    const tool_calls = toolInvocations
      ? toolInvocations.map((inv) => ({
          id: inv.id,
          type: 'function' as const,
          function: {
            name: inv.name,
            arguments: inv.parameters,
          },
          signature: inv.signature, // TODO: We should get via condition. It is gemini 3.0+ specific.
        }))
      : undefined;

    let assistantMsg: ApiAssistantMessage;
    const textContent = typeof processedContent === 'string' ? processedContent : null;

    if (tool_calls) {
      assistantMsg = {
        role: 'assistant',
        name: msg.name,
        content: textContent,
        tool_calls,
      };
      if (!assistantMsg.content) {
        assistantMsg.content = null;
      }
    } else {
      assistantMsg = {
        role: 'assistant',
        name: msg.name,
        content: processedContent,
      };
    }

    const apiMessages: ApiChatMessage[] = [];
    // Only add assistant message if it has content or tool calls
    if (assistantMsg.content || (assistantMsg.tool_calls && assistantMsg.tool_calls.length > 0)) {
      apiMessages.push(assistantMsg);
    }

    for (const inv of toolInvocations ?? []) {
      const toolMessage: ApiToolMessage = {
        role: 'tool',
        tool_call_id: inv.id,
        content: inv.result,
        name: inv.name,
      };
      apiMessages.push(toolMessage);
    }
    return apiMessages;
  }

  private async _buildMessageContent(
    msg: ChatMessage,
    depth: number,
  ): Promise<{ content: string | ApiChatContentPart[]; mediaTokens: number }> {
    const processedContent = applyPromptRegexScripts(
      this.macroSession!.evaluate(msg.mes),
      this.samplerSettings.regex_scripts,
      {
        placement: msg.is_user ? 'user' : 'assistant',
        depth,
      },
    );
    let mediaTokens = 0;

    const mediaEnabled =
      this.mediaContext && this.mediaContext.formatter !== 'text' && this.mediaContext.apiSettings.sendMedia;
    if (!mediaEnabled || !msg.extra.media || msg.extra.media.length === 0) {
      return { content: processedContent, mediaTokens: 0 };
    }

    const { modelCapabilities, apiSettings } = this.mediaContext;

    const contentParts: ApiChatContentPart[] = [];
    if (processedContent) {
      contentParts.push({ type: 'text', text: processedContent });
    }

    const ignoredMedia = msg.extra.ignored_media ?? [];
    for (const mediaItem of msg.extra.media) {
      if (ignoredMedia.includes(mediaItem.url) || (mediaItem.source === 'inline' && apiSettings.forbidExternalMedia)) {
        continue;
      }

      try {
        let dataUrl = mediaItem.url;
        if (mediaItem.type === 'image' && modelCapabilities.vision) {
          const compressed = await compressImage(dataUrl);
          contentParts.push({
            type: 'image_url',
            image_url: {
              url: compressed,
              detail: apiSettings.imageQuality,
            },
          });
          mediaTokens += await getImageTokenCost(compressed, apiSettings.imageQuality);
        } else if (
          (mediaItem.type === 'video' && modelCapabilities.video) ||
          (mediaItem.type === 'audio' && modelCapabilities.audio)
        ) {
          if (!isDataURL(dataUrl)) {
            const response = await fetch(dataUrl);
            if (response.ok) {
              const blob = await response.blob();
              dataUrl = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result as string);
                reader.onerror = reject;
                reader.readAsDataURL(blob);
              });
            }
          }

          if (mediaItem.type === 'video') {
            contentParts.push({ type: 'video_url', video_url: { url: dataUrl } });
            mediaTokens += 263 * Math.ceil(await getMediaDurationFromDataURL(dataUrl, 'video'));
          } else {
            contentParts.push({ type: 'audio_url', audio_url: { url: dataUrl } });
            mediaTokens += 32 * Math.ceil(await getMediaDurationFromDataURL(dataUrl, 'audio'));
          }
        } else if (mediaItem.type === 'text') {
          try {
            const response = await fetch(dataUrl);
            if (response.ok) {
              const textContent = await response.text();
              contentParts.push({ type: 'text', text: textContent });
              mediaTokens += await countTokens(textContent, this.tokenizer);
            }
          } catch (e) {
            console.error('Failed to fetch text file:', e);
          }
        }
      } catch (e) {
        console.error('Failed to process media item:', e);
      }
    }
    return { content: contentParts.length > 1 ? contentParts : processedContent, mediaTokens };
  }

  public async build(): Promise<ApiChatMessage[]> {
    if (this.builtMessages) return this.builtMessages;

    this.macroSession ??= macroService.createEvaluationSession({
      characters: this.characters,
      persona: this.persona,
      activeCharacter: this.character,
      group: this.group,
      chatHistory: this.chatHistory,
      chatMetadata: this.chatMetadata,
      random: this.macroRandom,
    });

    const options: PromptBuilderOptions = {
      books: this.books,
      characters: this.characters,
      group: this.group,
      chatMetadata: this.chatMetadata,
      chatHistory: this.chatHistory,
      samplerSettings: this.samplerSettings,
      persona: this.persona,
      tokenizer: this.tokenizer,
      worldInfo: this.worldInfo,
      generationId: this.generationId,
      mediaContext: this.mediaContext,
      promptInjections: this.promptInjections,
      macroEvaluation: this.macroEvaluation,
      macroRandom: this.macroRandom,
    };
    await eventEmitter.emit('prompt:building-started', options);
    const promptInjections = (options.promptInjections ?? []).map((injection, configuredOrder) => ({
      injection,
      configuredOrder,
    }));
    const finalMessages: ApiChatMessage[] = [];
    const includedPromptInjectionIds = new Set<string>();
    let currentTokenCount = 0;

    // 1. Process World Info
    const processor = new WorldInfoProcessor(
      {
        books: this.books,
        chat: this.chatHistory,
        characters: this.characters,
        settings: this.worldInfo,
        persona: this.persona,
        maxContext: this.maxContext,
        tokenizer: this.tokenizer,
        generationId: this.generationId,
        group: this.group,
        macroRandom: this.macroRandom,
        chatMetadata: this.chatMetadata,
      },
      this.macroSession,
    );

    this.processedWorldInfo = await processor.process();
    const { worldInfoBefore, worldInfoAfter, emBefore, emAfter } = this.processedWorldInfo;

    // 2. Build non-history prompts
    const fixedPrompts: ApiChatMessage[] = [];
    const configuredPrompts = this.samplerSettings.prompts.map((prompt, configuredOrder) => ({
      prompt,
      configuredOrder,
    }));
    for (const { prompt } of configuredPrompts) {
      validatePromptDefinition(prompt);
    }
    const enabledPrompts = configuredPrompts.filter(({ prompt }) => prompt.enabled);
    if (enabledPrompts.length === 0) {
      console.warn('No enabled prompts found in sampler settings.');
      return [];
    }
    const historyPlaceholder = {
      role: 'system' as const,
      content: '[[CHAT_HISTORY_PLACEHOLDER]]',
      name: 'system',
    };

    const isGroupContext = (this.group?.length ?? 0) > 1;

    for (const { prompt: promptDefinition } of enabledPrompts.filter(
      ({ prompt }) => prompt.injection_position !== 'in-chat',
    )) {
      const role = promptDefinition.role ?? 'system';
      const name =
        role === 'user'
          ? this.persona.name || '{{#raw}}{{user}}{{/raw}}'
          : role === 'assistant'
            ? this.character?.name || '{{#raw}}{{char}}{{/raw}}'
            : 'System';
      if (promptDefinition.marker) {
        switch (promptDefinition.identifier) {
          case 'chatHistory': {
            fixedPrompts.push(historyPlaceholder);
            break;
          }
          case 'charDescription': {
            const content = this.getProcessedContent((c) => c?.description);
            if (content) fixedPrompts.push({ role, content, name });
            break;
          }
          case 'charPersonality': {
            const content = this.getProcessedContent((c) => c?.personality);
            if (content) fixedPrompts.push({ role, content, name });
            break;
          }
          case 'scenario': {
            let content = '';
            if (this.chatMetadata?.promptOverrides?.scenario) {
              content = this.macroSession.evaluate(this.chatMetadata.promptOverrides.scenario);
            } else {
              content = this.getProcessedContent((c) => c?.scenario);
            }
            if (content) fixedPrompts.push({ role, content, name });
            break;
          }
          case 'dialogueExamples': {
            if (emBefore && emBefore.length > 0) {
              for (const em of emBefore) {
                fixedPrompts.push({ role, content: em, name });
              }
            }

            const content = this.getProcessedContent((c) => c?.mes_example);
            const formattedContent = content.split('\n').join('\n\n');
            if (content) fixedPrompts.push({ role, content: formattedContent, name });

            if (emAfter && emAfter.length > 0) {
              for (const em of emAfter) {
                fixedPrompts.push({ role, content: em, name });
              }
            }
            break;
          }
          case 'worldInfoBefore': {
            // WI processor already handles macros
            if (worldInfoBefore) fixedPrompts.push({ role, content: worldInfoBefore, name });
            break;
          }
          case 'worldInfoAfter': {
            if (worldInfoAfter) fixedPrompts.push({ role, content: worldInfoAfter, name });
            break;
          }
          case 'personaDescription': {
            const content = this.macroSession.evaluate(this.persona.description || '');
            if (content) fixedPrompts.push({ role, content, name });
            break;
          }
          case 'jailbreak': {
            const content = this.getProcessedContent((c) => c?.data?.post_history_instructions);
            if (content) fixedPrompts.push({ role, content, name });
            break;
          }
        }
      } else {
        if (promptDefinition.content) {
          const content = this.macroSession.evaluate(promptDefinition.content);
          if (content) fixedPrompts.push({ role, content, name });
        }
      }
    }

    const relativeInjections = promptInjections
      .filter(({ injection }) => injection.placement === 'relative')
      .sort((left, right) =>
        (left.injection.order ?? 100) !== (right.injection.order ?? 100)
          ? (left.injection.order ?? 100) - (right.injection.order ?? 100)
          : left.configuredOrder - right.configuredOrder,
      );
    fixedPrompts.unshift(
      ...relativeInjections
        .filter(({ injection }) => injection.content)
        .map(({ injection }) => {
          includedPromptInjectionIds.add(injection.id);
          return {
            role: injection.role ?? ('system' as const),
            name: injection.name ?? 'System',
            content: injection.content,
          };
        }),
    );

    // Add structured response system prompt if needed
    if (this.structuredResponse && this.structuredResponse.format !== 'native') {
      const systemPrompt = buildStructuredResponseSystemPrompt(
        this.structuredResponse as StructuredResponsePrompted,
        this.macroSession,
      );
      fixedPrompts.push({
        role: 'system',
        content: systemPrompt,
        name: 'System',
      });
    }

    for (const prompt of fixedPrompts) {
      if (prompt.content && prompt.content !== historyPlaceholder.content) {
        currentTokenCount += await countTokens(prompt.content, this.tokenizer);
      }
    }

    // 3. Build chat history
    const historyBudget = this.maxContext - currentTokenCount - (this.samplerSettings.max_tokens ?? 500);
    const historyMessages: ApiChatMessage[] = [];
    let historyTokenCount = 0;

    type BudgetedMessage = { apiMessage: ApiChatMessage; tokens: number; promptInjectionId?: string };
    const insertMessages = async (msgsWithTokens: BudgetedMessage[]): Promise<boolean> => {
      for (let i = msgsWithTokens.length - 1; i >= 0; i--) {
        const { apiMessage, tokens, promptInjectionId } = msgsWithTokens[i];
        if (historyTokenCount + tokens <= historyBudget) {
          historyTokenCount += tokens;
          historyMessages.unshift(apiMessage);
          if (promptInjectionId) includedPromptInjectionIds.add(promptInjectionId);
        } else {
          return false;
        }
      }
      return true;
    };

    const depthEntriesMap = new Map<number, BudgetedMessage[]>();
    if (this.processedWorldInfo.depthEntries.length > 0) {
      for (const entryItem of this.processedWorldInfo.depthEntries) {
        const msgs = await Promise.all(
          entryItem.entries.map(async (content) => {
            const transformedContent = applyPromptRegexScripts(content, this.samplerSettings.regex_scripts, {
              placement: entryItem.role === 'user' ? 'user' : entryItem.role === 'assistant' ? 'assistant' : 'system',
              depth: entryItem.depth,
            });
            const apiMessage = {
              role: entryItem.role,
              content: transformedContent,
              name: entryItem.role,
            } as ApiChatMessage;
            const tokens = await countTokens(transformedContent, this.tokenizer);
            return { apiMessage, tokens };
          }),
        );

        const list = depthEntriesMap.get(entryItem.depth) || [];
        depthEntriesMap.set(entryItem.depth, [...list, ...msgs]);
      }
    }

    const inChatEntries = [
      ...enabledPrompts
        .filter(({ prompt }) => prompt.injection_position === 'in-chat')
        .map(({ prompt, configuredOrder }) => ({
          kind: 'native' as const,
          prompt,
          depth: prompt.injection_depth ?? 0,
          order: prompt.injection_order ?? 100,
          role: prompt.role ?? ('system' as const),
          configuredOrder,
          sourceOrder: 0,
        })),
      ...promptInjections
        .filter(({ injection }) => injection.placement === 'in-chat')
        .map(({ injection, configuredOrder }) => ({
          kind: 'contributed' as const,
          injection,
          depth: injection.depth,
          order: injection.order ?? 100,
          role: injection.role ?? ('system' as const),
          configuredOrder,
          sourceOrder: 1,
        })),
    ].sort((left, right) => {
      if (left.depth !== right.depth) return left.depth - right.depth;
      if (left.order !== right.order) return left.order - right.order;
      const roleDifference = promptRolePriority[left.role] - promptRolePriority[right.role];
      if (roleDifference) return roleDifference;
      if (left.sourceOrder !== right.sourceOrder) return left.sourceOrder - right.sourceOrder;
      return left.configuredOrder - right.configuredOrder;
    });

    for (const entry of inChatEntries) {
      let apiMessage: ApiChatMessage;
      if (entry.kind === 'native') {
        const { prompt, depth, role } = entry;
        if (prompt.marker || !prompt.content) continue;
        const content = applyPromptRegexScripts(
          this.macroSession.evaluate(prompt.content),
          this.samplerSettings.regex_scripts,
          { placement: role, depth },
        );
        if (!content) continue;
        const name =
          role === 'user'
            ? this.persona.name || '{{#raw}}{{user}}{{/raw}}'
            : role === 'assistant'
              ? this.character?.name || '{{#raw}}{{char}}{{/raw}}'
              : 'System';
        apiMessage = { role, content, name };
      } else {
        const { injection, role } = entry;
        if (!injection.content) continue;
        apiMessage = { role, name: injection.name ?? 'System', content: injection.content };
      }
      const tokens = await countTokens(apiMessage.content, this.tokenizer);
      const list = depthEntriesMap.get(entry.depth) ?? [];
      list.push({
        apiMessage,
        tokens,
        promptInjectionId: entry.kind === 'contributed' ? entry.injection.id : undefined,
      });
      depthEntriesMap.set(entry.depth, list);
    }

    // Current depth counter (starts at 0 = end of chat)
    let currentDepth = 0;

    // Process Depth 0 (At the very end of history)
    if (depthEntriesMap.has(0)) {
      const msgs = depthEntriesMap.get(0)!;
      await insertMessages(msgs);
    }

    // Messages are prepared in chunks, newest first, so their token counts run in parallel:
    // each uncached count is a backend round trip, and a long chat fills the budget with hundreds of messages.
    let nextIndex = this.chatHistory.length - 1;
    historyLoop: while (nextIndex >= 0) {
      const chunk: { msg: ChatMessage; index: number; depth: number }[] = [];
      while (nextIndex >= 0 && chunk.length < HISTORY_TOKEN_COUNT_CHUNK) {
        const msg = this.chatHistory[nextIndex];
        if (!msg.is_system) chunk.push({ msg, index: nextIndex, depth: currentDepth + chunk.length });
        nextIndex--;
      }

      const prepared: { msg: ChatMessage; index: number; mediaTokens: number; apiMessages: ApiChatMessage[] }[] = [];
      for (const { msg, index, depth } of chunk) {
        const { content, mediaTokens } = await this._buildMessageContent(msg, depth);
        prepared.push({ msg, index, mediaTokens, apiMessages: this._toApiMessages(msg, content) });
      }
      const tokenCounts = await Promise.all(
        prepared.map(({ apiMessages }) => Promise.all(apiMessages.map((m) => countTokens(m.content, this.tokenizer)))),
      );

      for (const [chunkIndex, { msg, index, mediaTokens, apiMessages }] of prepared.entries()) {
        if (mediaTokens > 0) this.mediaTokenCost += mediaTokens;
        // Media cost belongs to the user or assistant message, which comes first; tool results follow it.
        const messagesToInsert = apiMessages.map((apiMessage, messageIndex) => ({
          apiMessage,
          tokens:
            tokenCounts[chunkIndex][messageIndex] +
            (messageIndex === 0 && apiMessage.role !== 'tool' ? mediaTokens : 0),
        }));

        const eventPayload = { apiMessages: messagesToInsert.map((m) => m.apiMessage) };
        await eventEmitter.emit('prompt:history-message-processing', eventPayload, {
          originalMessage: msg,
          isGroupContext,
          characters: this.characters,
          persona: this.persona,
          index,
          chatLength: this.chatHistory.length,
          generationId: this.generationId,
        });

        // Re-process messages after extensions have had a chance to modify them.
        const finalMessagesToInsert = await Promise.all(
          eventPayload.apiMessages.map(async (apiMessage) => {
            // Find original message to reuse token count if it exists
            const original = messagesToInsert.find((m) => m.apiMessage === apiMessage);
            if (original) {
              return original;
            }
            // Otherwise, calculate tokens for new messages added by extensions
            const tokens = await countTokens(apiMessage.content, this.tokenizer);
            return { apiMessage, tokens };
          }),
        );

        // Insert the generated messages, checking budget for each one
        const success = await insertMessages(finalMessagesToInsert);
        if (!success) {
          break historyLoop;
        }

        currentDepth++;

        // Inject depth entries for next depth
        if (depthEntriesMap.has(currentDepth)) {
          const msgs = depthEntriesMap.get(currentDepth)!;
          const success = await insertMessages(msgs);
          if (!success) {
            break historyLoop;
          }
        }
      }
    }

    // 4. Assemble final
    for (const prompt of fixedPrompts) {
      if (prompt.content === historyPlaceholder.content) {
        finalMessages.push(...historyMessages);
      } else {
        finalMessages.push(prompt);
      }
    }

    if (this.macroEvaluation !== 'preview') {
      this.macroVariablesChanged = this.macroSession.commit();
    }
    this.includedPromptInjectionIds = [...includedPromptInjectionIds];
    await eventEmitter.emit('prompt:built', finalMessages, { generationId: this.generationId });
    this.builtMessages = finalMessages;
    return finalMessages;
  }
}
