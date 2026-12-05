import { toRaw } from 'vue';
import { WorldInfoLogic, WorldInfoPosition, WorldInfoRole } from '../constants';
import type {
  Character,
  CharacterBook,
  CharacterBookEntry,
  ChatMessage,
  Persona,
  ProcessedWorldInfo,
  Tokenizer,
  WorldInfoBook,
  WorldInfoEntry,
  WorldInfoOptions,
  WorldInfoSettings,
} from '../types';
import { eventEmitter } from '../utils/event-emitter';
import { validateWorldInfoRole } from '../utils/world-info-role';
import { macroService, type MacroEvaluationSession } from './macro-service';

const DEFAULT_DEPTH = 4;
const DEFAULT_WEIGHT = 100;
const MAX_SCAN_DEPTH = 100;
/** World Info candidates token-counted together. Past the budget at most this many are counted unused. */
const BUDGET_TOKEN_COUNT_CHUNK = 32;

function worldInfoRoleToMessageRole(role: unknown, context: string): 'system' | 'user' | 'assistant' {
  switch (validateWorldInfoRole(role, context)) {
    case WorldInfoRole.SYSTEM:
      return 'system';
    case WorldInfoRole.USER:
      return 'user';
    case WorldInfoRole.ASSISTANT:
      return 'assistant';
  }
}

enum ScanState {
  NONE = 0,
  INITIAL = 1,
  RECURSION = 2,
  MIN_ACTIVATIONS = 3,
}

// --- Factory & Conversion Logic ---

export function createDefaultEntry(uid: number): WorldInfoEntry {
  return {
    uid,
    key: [],
    keysecondary: [],
    comment: 'New Entry',
    content: '',
    constant: false,
    vectorized: false,
    selective: false,
    selectiveLogic: WorldInfoLogic.AND_ANY,
    addMemo: false,
    order: 100,
    position: WorldInfoPosition.BEFORE_CHAR,
    disable: false,
    ignoreBudget: false,
    excludeRecursion: false,
    preventRecursion: false,
    matchPersonaDescription: false,
    matchCharacterDescription: false,
    matchCharacterPersonality: false,
    matchCharacterDepthPrompt: false,
    matchScenario: false,
    matchCreatorNotes: false,
    delayUntilRecursion: false,
    probability: 100,
    useProbability: false,
    depth: 4,
    outletName: '',
    group: '',
    groupOverride: false,
    groupWeight: 100,
    scanDepth: null,
    caseSensitive: null,
    matchWholeWords: null,
    useGroupScoring: null,
    automationId: '',
    role: WorldInfoRole.SYSTEM,
    sticky: null,
    cooldown: null,
    delay: null,
    characterFilterNames: [],
    characterFilterTags: [],
    characterFilterExclude: false,
    triggers: [],
  };
}

export function convertCharacterBookToWorldInfoBook(charBook: CharacterBook): WorldInfoBook {
  const entries: WorldInfoEntry[] = (charBook.entries || []).map((entry, index) => {
    const uid = entry.id !== undefined ? entry.id : index;
    return {
      uid,
      key: entry.keys || [],
      keysecondary: entry.secondary_keys || [],
      comment: entry.comment || '',
      content: entry.content || '',
      constant: entry.constant || false,
      selective: entry.selective || false,
      order: entry.insertion_order || 100,
      position:
        entry.extensions?.position ??
        (entry.position === 'before_char' ? WorldInfoPosition.BEFORE_CHAR : WorldInfoPosition.AFTER_CHAR),
      excludeRecursion: entry.extensions?.exclude_recursion ?? false,
      preventRecursion: entry.extensions?.prevent_recursion ?? false,
      delayUntilRecursion: entry.extensions?.delay_until_recursion ?? false,
      disable: entry.enabled === false,
      addMemo: !!entry.comment,
      probability: entry.extensions?.probability ?? 100,
      useProbability: entry.extensions?.useProbability ?? true,
      depth: entry.extensions?.depth ?? DEFAULT_DEPTH,
      selectiveLogic: entry.extensions?.selectiveLogic ?? WorldInfoLogic.AND_ANY,
      outletName: entry.extensions?.outlet_name ?? '',
      group: entry.extensions?.group ?? '',
      groupOverride: entry.extensions?.group_override ?? false,
      groupWeight: entry.extensions?.group_weight ?? DEFAULT_WEIGHT,
      scanDepth: entry.extensions?.scan_depth ?? null,
      caseSensitive: entry.extensions?.case_sensitive ?? null,
      matchWholeWords: entry.extensions?.match_whole_words ?? null,
      useGroupScoring: entry.extensions?.use_group_scoring ?? null,
      automationId: entry.extensions?.automation_id ?? '',
      role: validateWorldInfoRole(entry.extensions?.role ?? WorldInfoRole.SYSTEM, `World Info entry ${uid}`),
      vectorized: entry.extensions?.vectorized ?? false,
      sticky: entry.extensions?.sticky ?? null,
      cooldown: entry.extensions?.cooldown ?? null,
      delay: entry.extensions?.delay ?? null,
      matchPersonaDescription: entry.extensions?.match_persona_description ?? false,
      matchCharacterDescription: entry.extensions?.match_character_description ?? false,
      matchCharacterPersonality: entry.extensions?.match_character_personality ?? false,
      matchCharacterDepthPrompt: entry.extensions?.match_character_depth_prompt ?? false,
      matchScenario: entry.extensions?.match_scenario ?? false,
      matchCreatorNotes: entry.extensions?.match_creator_notes ?? false,
      characterFilterNames: [],
      characterFilterTags: [],
      characterFilterExclude: false,
      triggers: entry.extensions?.triggers || [],
      ignoreBudget: entry.extensions?.ignore_budget ?? false,
    };
  });

  return { name: charBook.name || 'Embedded Lorebook', entries };
}

export function convertWorldInfoBookToCharacterBook(wiBook: WorldInfoBook): CharacterBook {
  const entries: CharacterBookEntry[] = wiBook.entries.map((entry) => {
    return {
      id: entry.uid,
      keys: entry.key,
      secondary_keys: entry.keysecondary,
      comment: entry.comment,
      content: entry.content,
      constant: entry.constant,
      selective: entry.selective,
      insertion_order: entry.order,
      enabled: !entry.disable,
      position: entry.position === WorldInfoPosition.BEFORE_CHAR ? 'before_char' : 'after_char',
      use_regex: true,
      extensions: {
        position: entry.position,
        exclude_recursion: entry.excludeRecursion,
        prevent_recursion: entry.preventRecursion,
        delay_until_recursion: entry.delayUntilRecursion,
        probability: entry.probability,
        useProbability: entry.useProbability,
        depth: entry.depth,
        selectiveLogic: entry.selectiveLogic,
        outlet_name: entry.outletName,
        group: entry.group,
        group_override: entry.groupOverride,
        group_weight: entry.groupWeight,
        scan_depth: entry.scanDepth,
        case_sensitive: entry.caseSensitive,
        match_whole_words: entry.matchWholeWords,
        use_group_scoring: entry.useGroupScoring,
        automation_id: entry.automationId,
        role: entry.role,
        vectorized: entry.vectorized,
        sticky: entry.sticky,
        cooldown: entry.cooldown,
        delay: entry.delay,
        match_persona_description: entry.matchPersonaDescription,
        match_character_description: entry.matchCharacterDescription,
        match_character_personality: entry.matchCharacterPersonality,
        match_character_depth_prompt: entry.matchCharacterDepthPrompt,
        match_scenario: entry.matchScenario,
        match_creator_notes: entry.matchCreatorNotes,
        characterFilterNames: entry.characterFilterNames,
        characterFilterTags: entry.characterFilterTags,
        characterFilterExclude: entry.characterFilterExclude,
        triggers: entry.triggers,
        ignore_budget: entry.ignoreBudget,
      },
    };
  });

  return { name: wiBook.name, entries };
}

// --- Processor Logic ---

interface ProcessingEntry extends WorldInfoEntry {
  world: string;
}

type KeyGroup = 'primary' | 'secondary';

interface ScoredEntry {
  entry: ProcessingEntry;
  score: number;
}

/** Text an entry's keys are matched against, with its lowercase form made once on first use. */
class ScanText {
  #lower: string | undefined;

  constructor(readonly text: string) {}

  get lower(): string {
    this.#lower ??= this.text.toLowerCase();
    return this.#lower;
  }
}

class WorldInfoBuffer {
  #depthBuffer: string[] = [];
  #recurseBuffer: string[] = [];
  #injectBuffer: string[] = [];
  #settings: WorldInfoSettings;
  #character: Character;
  #persona: Persona;
  #skew = 0;

  constructor(chat: ChatMessage[], settings: WorldInfoSettings, characters: Character[], persona: Persona) {
    this.#settings = settings;
    this.#character = characters[0];
    this.#persona = persona;
    this.#initDepthBuffer(chat);
  }

  // Entries with the same depth and match options scan the same text, so it is built once per scan pass.
  #scanTexts = new Map<string, ScanText>();
  // Compiled key regexes; null marks a key that is not a valid regex.
  #regexes = new Map<string, RegExp | null>();

  #initDepthBuffer(chat: ChatMessage[]) {
    this.#depthBuffer = chat
      .slice(-MAX_SCAN_DEPTH)
      .map((msg) => msg.mes)
      .reverse();
  }

  #isCaseSensitive(entry: WorldInfoEntry): boolean {
    return entry.caseSensitive ?? this.#settings.caseSensitive;
  }

  #getRegex(key: string, pattern: string, flags: string): RegExp | null {
    let regex = this.#regexes.get(key);
    if (regex === undefined) {
      try {
        regex = new RegExp(pattern, flags);
      } catch (e) {
        console.warn(`Invalid regex in World Info entry: ${key}`, e);
        regex = null;
      }
      this.#regexes.set(key, regex);
    }
    // A cached global or sticky regex keeps its position between calls.
    if (regex) regex.lastIndex = 0;
    return regex;
  }

  get(entry: WorldInfoEntry, scanState: ScanState): ScanText {
    const entryScanDepth = entry.scanDepth ?? this.#settings.depth;
    const depth = entryScanDepth + this.#skew;
    const includesRecursion = scanState !== ScanState.MIN_ACTIVATIONS;
    const cacheKey = [
      depth,
      entry.matchCharacterDescription,
      entry.matchCharacterPersonality,
      entry.matchCharacterDepthPrompt,
      entry.matchCreatorNotes,
      entry.matchScenario,
      entry.matchPersonaDescription,
      includesRecursion,
    ].join('|');
    const cached = this.#scanTexts.get(cacheKey);
    if (cached) return cached;

    let buffer = this.#depthBuffer.slice(0, depth).join('\n');

    if (entry.matchCharacterDescription) buffer += `\n${this.#character.description ?? ''}`;
    if (entry.matchCharacterPersonality) buffer += `\n${this.#character.personality ?? ''}`;
    if (entry.matchCharacterDepthPrompt) buffer += `\n${this.#character.data?.depth_prompt?.prompt ?? ''}`;
    if (entry.matchCreatorNotes) buffer += `\n${this.#character.data?.creator_notes ?? ''}`;
    if (entry.matchScenario) buffer += `\n${this.#character.scenario ?? ''}`;
    if (entry.matchPersonaDescription) buffer += `\n${this.#persona.description ?? ''}`;

    if (this.#injectBuffer.length > 0) {
      buffer += `\n${this.#injectBuffer.join('\n')}`;
    }

    // Min activations should not include the recursion buffer
    if (this.#recurseBuffer.length > 0 && includesRecursion) {
      buffer += `\n${this.#recurseBuffer.join('\n')}`;
    }

    const scanText = new ScanText(buffer);
    this.#scanTexts.set(cacheKey, scanText);
    return scanText;
  }

  /**
   * Returns a score > 0 if match found.
   * For regex, returns match length.
   * For string, returns needle length.
   */
  getMatchScore(haystack: ScanText, needle: string, entry: WorldInfoEntry): number {
    const regexMatch = needle.match(/^\/(.+)\/([a-z]*)$/);
    if (regexMatch) {
      const regex = this.#getRegex(needle, regexMatch[1], regexMatch[2]);
      const match = regex?.exec(haystack.text);
      // Use length of the full match as score
      return match ? match[0].length || 1 : 0;
    }

    const caseSensitive = this.#isCaseSensitive(entry);
    const transformedHaystack = caseSensitive ? haystack.text : haystack.lower;
    const transformedNeedle = caseSensitive ? needle : needle.toLowerCase();
    const matchWholeWords = entry.matchWholeWords ?? this.#settings.matchWholeWords;

    if (matchWholeWords) {
      const escapedNeedle = transformedNeedle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = this.#getRegex(`\\b${escapedNeedle}\\b`, `\\b${escapedNeedle}\\b`, '');
      const match = regex?.exec(transformedHaystack);
      return match ? match[0].length : 0;
    }

    if (transformedHaystack.includes(transformedNeedle)) {
      return transformedNeedle.length;
    }

    return 0;
  }

  matchKeys(haystack: ScanText, needle: string, entry: WorldInfoEntry): boolean {
    return this.getMatchScore(haystack, needle, entry) > 0;
  }

  addRecurse(message: string) {
    this.#recurseBuffer.push(message);
    this.#scanTexts.clear();
  }

  addInject(message: string) {
    this.#injectBuffer.push(message);
    this.#scanTexts.clear();
  }

  hasRecurse() {
    return this.#recurseBuffer.length > 0;
  }

  advanceScan() {
    this.#skew++;
  }

  getDepth() {
    return this.#settings.depth + this.#skew;
  }
}

export class WorldInfoProcessor {
  public chat: ChatMessage[];
  public characters: Character[];
  public character: Character;
  public settings: WorldInfoSettings;
  public maxContext: number;
  public books: WorldInfoBook[];
  public persona: Persona;
  public tokenizer: Tokenizer;
  public generationId: string;
  public chatMetadata?: WorldInfoOptions['chatMetadata'];
  public group?: Character[];
  public macroRandom?: () => number;
  private readonly macroSession: MacroEvaluationSession;
  private readonly substitutedKeys = new WeakMap<ProcessingEntry, Record<KeyGroup, Map<number, string>>>();
  private readonly substitutedContents = new Map<string, string>();

  constructor(
    {
      chat,
      characters,
      settings,
      books,
      maxContext,
      persona,
      tokenizer,
      generationId,
      chatMetadata,
      group,
      macroRandom,
    }: WorldInfoOptions,
    macroSession?: MacroEvaluationSession,
  ) {
    this.chat = chat;
    this.characters = characters;
    this.character = characters[0];
    this.settings = settings;
    this.books = books;
    this.persona = persona;
    this.maxContext = maxContext;
    this.tokenizer = tokenizer;
    this.generationId = generationId;
    this.chatMetadata = chatMetadata;
    this.group = group;
    this.macroRandom = macroRandom;
    this.macroSession =
      macroSession ??
      macroService.createEvaluationSession({
        characters: this.characters,
        group,
        persona: this.persona,
        activeCharacter: this.character,
        chatHistory: this.chat,
        chatMetadata,
        random: macroRandom,
      });
  }

  private checkFilters(entry: ProcessingEntry, scanState: ScanState): boolean {
    // 0. Disable check
    if (entry.disable) return false;

    // 1. Decorators
    if (entry.content.trim().startsWith('@@dont_activate')) return false;

    // 2. Check Delay (Skip if chat length is less than delay)
    if (entry.delay && this.chat.length < entry.delay) {
      return false;
    }

    // 3. Recursion Logic
    // If scanning for recursion, and entry prohibits it
    if (scanState === ScanState.RECURSION && this.settings.recursive && entry.excludeRecursion) {
      return false;
    }

    // If delayUntilRecursion is set, it should only activate during Recursion phase
    // For simplicity, we treat boolean true as "Level 1" recursion
    if (entry.delayUntilRecursion) {
      if (scanState !== ScanState.RECURSION) return false;
    }

    // 4. Character Filters
    const hasNameFilter = entry.characterFilterNames && entry.characterFilterNames.length > 0;
    const hasTagFilter = entry.characterFilterTags && entry.characterFilterTags.length > 0;

    // If no filters are set, we pass
    if (!hasNameFilter && !hasTagFilter) {
      return true;
    }

    let match = false;

    // Name Match
    if (hasNameFilter) {
      if (entry.characterFilterNames.includes(this.character.name)) {
        match = true;
      }
    }

    // Tag Match
    if (!match && hasTagFilter && this.character.tags) {
      const charTags = this.character.tags.map((t) => t.toLowerCase());
      const filterTags = entry.characterFilterTags.map((t) => t.toLowerCase());
      if (filterTags.some((t) => charTags.includes(t))) {
        match = true;
      }
    }

    // Handle Exclude logic
    if (entry.characterFilterExclude) {
      return !match;
    }

    return match;
  }

  private shouldUseScoring(entry: WorldInfoEntry): boolean {
    return entry.useGroupScoring ?? this.settings.useGroupScoring;
  }

  private evaluateEntryContent(entry: ProcessingEntry): string {
    const key = `${entry.world}.${entry.uid}`;
    const cached = this.substitutedContents.get(key);
    if (cached !== undefined) return cached;
    const content = this.macroSession.evaluate(entry.content);
    this.substitutedContents.set(key, content);
    return content;
  }

  private evaluateEntryKey(entry: ProcessingEntry, key: string, keyGroup: KeyGroup, keyIndex: number): string {
    let entryCache = this.substitutedKeys.get(entry);
    if (!entryCache) {
      entryCache = { primary: new Map(), secondary: new Map() };
      this.substitutedKeys.set(entry, entryCache);
    }

    const cached = entryCache[keyGroup].get(keyIndex);
    if (cached !== undefined) return cached;
    const substitutedKey = this.macroSession.evaluate(key);
    entryCache[keyGroup].set(keyIndex, substitutedKey);
    return substitutedKey;
  }

  public async process(): Promise<ProcessedWorldInfo> {
    const options: WorldInfoOptions = {
      chat: this.chat,
      characters: this.characters,
      settings: this.settings,
      books: this.books,
      persona: this.persona,
      maxContext: this.maxContext,
      tokenizer: this.tokenizer,
      generationId: this.generationId,
      chatMetadata: this.chatMetadata,
      group: this.group,
      macroRandom: this.macroRandom,
    };
    await eventEmitter.emit('world-info:processing-started', options);

    const buffer = new WorldInfoBuffer(this.chat, this.settings, this.characters, this.persona);
    const allActivatedEntries = new Map<string, ProcessingEntry>(); // Key: world.uid

    let scanState: ScanState = ScanState.INITIAL;
    let loopCount = 0;
    let tokenBudgetOverflowed = false;

    let budget = Math.round((this.settings.budget * this.maxContext) / 100) || 1;
    if (this.settings.budgetCap > 0 && budget > this.settings.budgetCap) {
      budget = this.settings.budgetCap;
    }

    // Copy from the raw entries: copying thousands of them through reactive proxies is slow.
    const allEntries: ProcessingEntry[] = this.books.flatMap((book) =>
      toRaw(book).entries.map((entry) => ({
        ...entry,
        role: validateWorldInfoRole(entry.role, `World Info entry ${book.name}/${entry.uid}`),
        world: book.name,
      })),
    );
    const sortedEntries = allEntries.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

    // Determine available recursion delay levels
    const availableRecursionDelayLevels = [
      ...new Set(
        sortedEntries
          .filter((e) => e.delayUntilRecursion)
          .map((e) => (e.delayUntilRecursion === true ? 1 : (e.delayUntilRecursion as number))),
      ),
    ].sort((a, b) => a - b);
    let currentRecursionDelayLevel = availableRecursionDelayLevels.shift() ?? 0;

    while (scanState !== ScanState.NONE) {
      if (this.settings.maxRecursionSteps && loopCount >= this.settings.maxRecursionSteps) {
        break;
      }
      loopCount++;

      let nextScanState = ScanState.NONE;
      const activatedInThisLoop: ScoredEntry[] = [];

      for (const entry of sortedEntries) {
        const uniqueId = `${entry.world}.${entry.uid}`;
        if (allActivatedEntries.has(uniqueId)) continue;

        if (!this.checkFilters(entry, scanState)) continue;

        // Recursion Level Check
        if (
          scanState === ScanState.RECURSION &&
          entry.delayUntilRecursion &&
          (entry.delayUntilRecursion === true ? 1 : entry.delayUntilRecursion) > currentRecursionDelayLevel
        ) {
          continue;
        }

        if (entry.constant) {
          activatedInThisLoop.push({ entry, score: 0 });
          continue;
        }

        if (!entry.key || entry.key.length === 0) continue;

        const textToScan = buffer.get(entry, scanState);
        if (!textToScan.text) continue;

        const useScoring = this.shouldUseScoring(entry);
        let entryScore = 0;
        let hasPrimaryKeyMatch = false;

        // Check Primary Keys
        for (const [keyIndex, key] of entry.key.entries()) {
          const subbedKey = this.evaluateEntryKey(entry, key, 'primary', keyIndex);
          if (subbedKey) {
            const score = buffer.getMatchScore(textToScan, subbedKey, entry);
            if (score > 0) {
              hasPrimaryKeyMatch = true;
              entryScore += score;
              // If not using scoring, we can just stop at first match
              if (!useScoring) break;
            }
          }
        }

        if (hasPrimaryKeyMatch) {
          const hasSecondary = entry.keysecondary && entry.keysecondary.length > 0;
          let secondaryLogicPassed = true;

          if (hasSecondary) {
            let hasAnySecondaryMatch = false;
            let hasAllSecondaryMatch = true;

            for (const [keyIndex, key] of entry.keysecondary.entries()) {
              const subbedKey = this.evaluateEntryKey(entry, key, 'secondary', keyIndex);
              if (subbedKey) {
                const score = buffer.getMatchScore(textToScan, subbedKey, entry);
                if (score > 0) {
                  hasAnySecondaryMatch = true;
                  if (useScoring) entryScore += score;
                } else {
                  hasAllSecondaryMatch = false;
                }
              }
            }

            switch (entry.selectiveLogic as WorldInfoLogic) {
              case WorldInfoLogic.AND_ANY:
                secondaryLogicPassed = hasAnySecondaryMatch;
                break;
              case WorldInfoLogic.AND_ALL:
                secondaryLogicPassed = hasAllSecondaryMatch;
                break;
              case WorldInfoLogic.NOT_ALL:
                secondaryLogicPassed = !hasAllSecondaryMatch;
                break;
              case WorldInfoLogic.NOT_ANY:
                secondaryLogicPassed = !hasAnySecondaryMatch;
                break;
            }
          }

          if (secondaryLogicPassed) {
            activatedInThisLoop.push({ entry, score: entryScore });
          }
        }
      }

      // --- Group Resolution Logic ---

      // 1. Initialize blocked groups from previously activated entries
      const blockedGroups = new Set<string>();
      for (const entry of allActivatedEntries.values()) {
        if (entry.group) {
          blockedGroups.add(entry.group);
        }
      }

      // 2. Sort current candidates by Priority (Score > Weight > Order)
      // This ensures that when we process them, the "best" one wins the group slot for this loop.
      activatedInThisLoop.sort((a, b) => {
        // Higher Score first
        if (a.score !== b.score) return b.score - a.score;
        // Higher Weight first
        if ((a.entry.groupWeight ?? 100) !== (b.entry.groupWeight ?? 100))
          return (b.entry.groupWeight ?? 100) - (a.entry.groupWeight ?? 100);
        // Lower Order first
        return (a.entry.order ?? 100) - (b.entry.order ?? 100);
      });

      const groupFilteredCandidates: ProcessingEntry[] = [];
      const processedGroupsInLoop = new Set<string>();

      for (const { entry } of activatedInThisLoop) {
        if (entry.group) {
          // If blocked by previous loops
          if (blockedGroups.has(entry.group)) continue;
          // If another entry in this loop already took the spot
          if (processedGroupsInLoop.has(entry.group)) continue;

          // Claim the group for this loop
          processedGroupsInLoop.add(entry.group);
        }
        groupFilteredCandidates.push(entry);
      }

      // 3. Restore Insertion Order for Budgeting
      // We sorted by weight to pick winners, but now we need to insert based on 'order'
      // so that high-priority (low order) entries get budget first.
      groupFilteredCandidates.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

      const successfulNewEntries: ProcessingEntry[] = [];
      let newContentForRecursion = '';
      let currentUsedBudget = 0;

      // Budget tokens are counted a chunk of candidates at a time, in parallel:
      // each uncached count is a backend round trip.
      const budgetTokens = new Map<ProcessingEntry, number>();

      for (const [candidateIndex, entry] of groupFilteredCandidates.entries()) {
        if (tokenBudgetOverflowed && !entry.ignoreBudget) continue;

        const roll = Math.random() * 100;
        if (entry.useProbability && roll > entry.probability) continue;

        const substitutedContent = this.evaluateEntryContent(entry);
        if (!budgetTokens.has(entry)) {
          const chunk = groupFilteredCandidates
            .slice(candidateIndex, candidateIndex + BUDGET_TOKEN_COUNT_CHUNK)
            .filter((candidate) => !budgetTokens.has(candidate) && !(tokenBudgetOverflowed && !candidate.ignoreBudget));
          const counts = await Promise.all(
            chunk.map((candidate) => this.tokenizer.getTokenCount(`\n${this.evaluateEntryContent(candidate)}`)),
          );
          chunk.forEach((candidate, i) => budgetTokens.set(candidate, counts[i]));
        }
        const tokens = budgetTokens.get(entry)!;

        if (!entry.ignoreBudget && currentUsedBudget + tokens > budget) {
          tokenBudgetOverflowed = true;
          continue;
        }

        currentUsedBudget += tokens;
        successfulNewEntries.push(entry);
        allActivatedEntries.set(`${entry.world}.${entry.uid}`, entry);

        await eventEmitter.emit('world-info:entry-activated', entry, { generationId: this.generationId });

        if (this.settings.recursive && !entry.preventRecursion) {
          newContentForRecursion += `\n${substitutedContent}`;
        }
      }

      // Determine next state
      if (this.settings.recursive && !tokenBudgetOverflowed && successfulNewEntries.length > 0) {
        nextScanState = ScanState.RECURSION;
      }

      // Min Activations Check
      const minActivationsNotSatisfied =
        this.settings.minActivations > 0 && allActivatedEntries.size < this.settings.minActivations;

      if (
        nextScanState === ScanState.NONE &&
        !tokenBudgetOverflowed &&
        minActivationsNotSatisfied &&
        scanState !== ScanState.RECURSION // Don't trigger min activations if we just came from recursion, unless logic dictates
      ) {
        const overMax =
          (this.settings.minActivationsDepthMax > 0 && buffer.getDepth() > this.settings.minActivationsDepthMax) ||
          buffer.getDepth() > this.chat.length;

        if (!overMax) {
          nextScanState = ScanState.MIN_ACTIVATIONS;
          buffer.advanceScan();
        }
      }

      // Recursive Delay Level Logic
      if (nextScanState === ScanState.NONE && availableRecursionDelayLevels.length > 0) {
        nextScanState = ScanState.RECURSION;
        currentRecursionDelayLevel = availableRecursionDelayLevels.shift() ?? 0;
      }

      if (nextScanState !== ScanState.NONE && newContentForRecursion) {
        buffer.addRecurse(newContentForRecursion);
      }

      scanState = nextScanState;
    }

    const result: ProcessedWorldInfo = {
      worldInfoBefore: '',
      worldInfoAfter: '',
      anBefore: [],
      anAfter: [],
      emBefore: [],
      emAfter: [],
      depthEntries: [],
      outletEntries: {},
      triggeredEntries: {},
    };

    const finalEntries = Array.from(allActivatedEntries.values()).sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

    for (const entry of finalEntries) {
      if (!result.triggeredEntries[entry.world]) {
        result.triggeredEntries[entry.world] = [];
      }
      result.triggeredEntries[entry.world].push(entry);

      const content = this.evaluateEntryContent(entry);
      if (!content) continue;

      switch (entry.position) {
        case WorldInfoPosition.BEFORE_CHAR:
          result.worldInfoBefore += `${content}\n`;
          break;
        case WorldInfoPosition.AFTER_CHAR:
          result.worldInfoAfter += `${content}\n`;
          break;
        case WorldInfoPosition.BEFORE_AN:
          result.anBefore.push(content);
          break;
        case WorldInfoPosition.AFTER_AN:
          result.anAfter.push(content);
          break;
        case WorldInfoPosition.BEFORE_EM:
          result.emBefore.push(content);
          break;
        case WorldInfoPosition.AFTER_EM:
          result.emAfter.push(content);
          break;
        case WorldInfoPosition.AT_DEPTH:
          result.depthEntries.push({
            depth: entry.depth,
            role: worldInfoRoleToMessageRole(entry.role, `World Info entry ${entry.world}/${entry.uid}`),
            entries: [content],
          });
          break;
        case WorldInfoPosition.OUTLET:
          if (entry.outletName) {
            if (!result.outletEntries[entry.outletName]) result.outletEntries[entry.outletName] = [];
            result.outletEntries[entry.outletName].push(content);
          }
          break;
      }
    }

    result.worldInfoBefore = result.worldInfoBefore.trim();
    result.worldInfoAfter = result.worldInfoAfter.trim();

    await eventEmitter.emit('world-info:processing-finished', result, { generationId: this.generationId });
    return result;
  }
}
