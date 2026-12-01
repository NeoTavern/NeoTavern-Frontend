<script setup lang="ts">
import type { PropType } from 'vue';
import { computed, markRaw, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useAnimationControl } from '../../composables/useAnimationControl';
import { useStrictI18n } from '../../composables/useStrictI18n';
import { toast } from '../../composables/useToast';
import { GenerationMode } from '../../constants';
import { useCharacterStore } from '../../stores/character.store';
import { useChatSelectionStore } from '../../stores/chat-selection.store';
import { useChatStore } from '../../stores/chat.store';
import { useComponentRegistryStore } from '../../stores/component-registry.store';
import { usePersonaStore } from '../../stores/persona.store';
import { usePopupStore } from '../../stores/popup.store';
import { usePromptStore } from '../../stores/prompt.store';
import { useSettingsStore } from '../../stores/settings.store';
import { useUiStore } from '../../stores/ui.store';
import type { ChatMessage, PopupShowOptions, RegexScript, ZoomedAvatarTool } from '../../types';
import { POPUP_RESULT, POPUP_TYPE } from '../../types';
import type { TextareaToolDefinition } from '../../types/ExtensionAPI';
import { resolveAvatarUrls } from '../../utils/character';
import {
  formatMessage,
  formatReasoning,
  getChatHistoryDepth,
  getMessageDisplayText,
  regexScriptsUseDepth,
} from '../../utils/chat';
import { formatTimeStamp } from '../../utils/commons';
import { isDataURL } from '../../utils/media';
import { SmartAvatar } from '../common';
import { Button, Textarea } from '../UI';
import PromptItemizationPopup from './PromptItemizationPopup.vue';

const props = defineProps({
  message: {
    type: Object as PropType<ChatMessage>,
    required: true,
  },
  index: {
    type: Number,
    required: true,
  },
  toolSteps: {
    type: Array as PropType<{ message: ChatMessage; index: number }[]>,
    default: undefined,
  },
  regexScripts: {
    type: Array as PropType<RegexScript[]>,
    default: undefined,
  },
});

const { t } = useStrictI18n();
const characterStore = useCharacterStore();
const uiStore = useUiStore();
const chatStore = useChatStore();
const chatSelectionStore = useChatSelectionStore();
const settingsStore = useSettingsStore();
const personaStore = usePersonaStore();
const popupStore = usePopupStore();
const promptStore = usePromptStore();
const componentRegistryStore = useComponentRegistryStore();

const extensionButtons = computed(() => {
  const visible = [...componentRegistryStore.messageButtonRegistry.values()].filter(
    (button) => button.visible?.(props.message, props.index) ?? true,
  );
  return {
    start: visible.filter((button) => button.placement === 'start'),
    end: visible.filter((button) => button.placement !== 'start'),
  };
});

const extensionDecorations = computed(() =>
  [...componentRegistryStore.messageDecorationRegistry.values()].filter(
    (decoration) => decoration.visible?.(props.message, props.index) ?? true,
  ),
);
const { animationsDisabled } = useAnimationControl();
const chatTransitionsEnabled = computed(() => !animationsDisabled.value && !chatStore.isChatLoading);
const expandTransitionName = computed(() => (chatTransitionsEnabled.value ? 'expand' : undefined));

const editedContent = ref('');
const editedReasoning = ref('');
const isEditingReasoning = ref(false);
const isReasoningCollapsed = ref(false);
const editTextarea = ref<InstanceType<typeof Textarea>>();
const messageContent = ref<HTMLElement>();
const editTextareaHeight = ref<string>();
const minEditTextareaRows = 3;

const isContentCollapsed = ref(false);
const isToolStepsCollapsed = ref(true);
const collapsedToolSteps = ref<Set<number>>(new Set());

const isEditing = computed(() => chatStore.activeMessageEditState?.index === props.index);
const hasReasoning = computed(() => props.message.extra.reasoning && props.message.extra.reasoning.trim().length > 0);
const hasItemizedPrompt = computed(() => !!promptStore.getItemizedPrompt(props.index, props.message.swipe_id ?? 0));
const isSmallSys = computed(() => !!props.message.extra.isSmallSys);
const formattedTokensPerSecond = computed(() => {
  const tps = props.message.extra.tokens_per_second;
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return '';

  return tps >= 10 ? Math.round(tps).toString() : tps.toFixed(1);
});

onMounted(() => {
  isReasoningCollapsed.value = settingsStore.settings.ui?.chat?.reasoningCollapsed ?? false;
  if (isSmallSys.value) {
    isContentCollapsed.value = true;
  }
});

const isSelectionMode = computed(() => chatSelectionStore.isSelectionMode);
const isSelected = computed(() => chatSelectionStore.selectedMessageIndices.has(props.index));

function handleSelectionClick() {
  if (isSelectionMode.value) {
    chatSelectionStore.toggleMessageSelection(props.index, chatStore.activeChat!.messages.length);
  }
}

watch(isEditing, async (editing) => {
  if (editing) {
    editedContent.value = props.message.mes;
    editedReasoning.value = props.message.extra.reasoning ?? '';
    isEditingReasoning.value = !!props.message.extra.reasoning;
    await nextTick();
    editTextarea.value?.focus();
  } else {
    isEditingReasoning.value = false;
    editTextareaHeight.value = undefined;
  }
});

const resolvedCharacterAvatar = computed(() => {
  if (props.message.is_user) return undefined;

  if (props.message.original_avatar) {
    const character = characterStore.characters.find((c) => c.avatar === props.message.original_avatar);
    if (character) return character.avatar;
  }

  const character = characterStore.characters.find((c) => c.name === props.message.name);
  return character?.avatar;
});

const avatarUrls = computed(() => {
  return resolveAvatarUrls({
    type: 'avatar',
    file: resolvedCharacterAvatar.value,
    isUser: props.message.is_user || false,
    forceAvatar: props.message.force_avatar,
    activePlayerAvatar: personaStore.activePersona?.avatarId,
  });
});

const charNameForAvatar = computed(() => {
  if (props.message.is_user) {
    return personaStore.activePersona?.name ?? null;
  }
  return props.message.name;
});

function handleAvatarClick() {
  if (isSelectionMode.value) return; // Disable zoom in selection mode
  uiStore.toggleZoomedAvatar({
    src: avatarUrls.value.full,
    charName: charNameForAvatar.value || t('chat.media.avatar'),
  });
}

const formattedTimestamp = computed(() => {
  return formatTimeStamp(props.message.send_date);
});

const forbidExternalMedia = computed(() => settingsStore.settings.ui.chat.forbidExternalMedia);
const scriptsUseDepth = computed(() => regexScriptsUseDepth(props.regexScripts));

// Depth reads the rest of the chat, so it is only computed when a script needs it; otherwise adding or
// hiding a message would re-render every message before it.
function historyDepth(index: number): number | undefined {
  if (!scriptsUseDepth.value) return undefined;
  const chatMessages = chatStore.activeChat?.messages;
  return chatMessages ? getChatHistoryDepth(chatMessages, index) : undefined;
}
const depth = computed(() => historyDepth(props.index));

const isStreaming = computed(() => {
  const messages = chatStore.activeChat?.messages;
  return chatStore.isGenerating && !!messages && props.index === messages.length - 1;
});

// While a reply streams in, its markdown is rendered at most once per frame instead of once per chunk.
const displayText = computed(() => getMessageDisplayText(props.message));
const renderedText = ref(displayText.value);
let pendingTextFrame: number | null = null;
watch(displayText, (text) => {
  if (!isStreaming.value) {
    if (pendingTextFrame !== null) cancelAnimationFrame(pendingTextFrame);
    pendingTextFrame = null;
    renderedText.value = text;
    return;
  }
  if (pendingTextFrame !== null) return;
  pendingTextFrame = requestAnimationFrame(() => {
    pendingTextFrame = null;
    renderedText.value = displayText.value;
  });
});
onUnmounted(() => {
  if (pendingTextFrame !== null) cancelAnimationFrame(pendingTextFrame);
});

const formattedContent = computed(() =>
  formatMessage(props.message, forbidExternalMedia.value, {
    regexScripts: props.regexScripts,
    depth: depth.value,
    text: renderedText.value,
    streaming: isStreaming.value,
  }),
);

const formattedReasoning = computed(() => {
  return formatReasoning(props.message, forbidExternalMedia.value);
});

// Helper for formatted tool steps
const formattedToolSteps = computed(() => {
  if (!props.toolSteps) return [];
  return props.toolSteps.map((step) => {
    const msg = step.message;
    const isAssistant = !msg.is_user && !msg.is_system;
    const tools = msg.extra?.tool_invocations || [];
    const formattedBody = formatMessage(msg, forbidExternalMedia.value, {
      regexScripts: props.regexScripts,
      depth: historyDepth(step.index),
    });
    const formattedReasoningContent = formatReasoning(msg, forbidExternalMedia.value);
    const hasReasoningContent = msg.extra.reasoning && msg.extra.reasoning.trim().length > 0;

    // For assistant messages in tool chain, content is usually reasoning.
    // For system messages, content is result.
    return {
      index: step.index,
      isAssistant,
      isSystem: msg.is_system,
      toolNames: tools.map((t) => t.displayName).join(', '),
      content: formattedBody,
      reasoning: formattedReasoningContent,
      hasReasoning: hasReasoningContent,
      rawMessage: msg,
    };
  });
});

const attachmentMediaItems = computed(() => {
  if (!props.message.extra.media) return [];
  return (
    props.message.extra.media
      // Filter for non-inline media to show in the grid
      .filter((item) => item.source !== 'inline')
      .map((item, idx) => {
        const key = `${props.index}-${props.message.swipe_id ?? 0}-${idx}`;
        let src = item.url;
        // Data URLs are used directly. Uploaded files that are saved will have a relative path.
        if (item.source === 'upload' && !isDataURL(src)) {
          // Assuming saved uploads are served from a known endpoint if not a data URL
          // No change needed if the URL is already a correct relative path like '/user-uploads/...'
        }
        return {
          ...item,
          key,
          src: src, // URL for display
          fullSrc: src, // URL for zoom
        };
      })
  );
});

const hasAttachments = computed(() => attachmentMediaItems.value.length > 0);

function handleAttachmentClick(mediaItem: (typeof attachmentMediaItems.value)[0]) {
  if (isSelectionMode.value) return; // Disable zoom in selection mode

  if (mediaItem.type === 'image') {
    const tools = computed<ZoomedAvatarTool[]>(() => {
      const currentIgnored = props.message.extra.ignored_media ?? [];
      const isIgnored = currentIgnored.includes(mediaItem.src);
      return [
        {
          id: 'toggle-ignore-image',
          icon: isIgnored ? 'eye' : 'eye-slash',
          title: isIgnored ? t('chat.buttons.unignoreImage') : t('chat.buttons.ignoreImage'),
          onClick: () => {
            toggleIgnoredMedia(mediaItem.src);
          },
        },
      ];
    });

    uiStore.toggleZoomedAvatar({
      src: mediaItem.fullSrc,
      charName: mediaItem.title || t('common.image'),
      tools,
    });
  }
  // Could add handlers for video/audio later
}

function toggleIgnoredMedia(url: string) {
  const currentIgnored = props.message.extra.ignored_media ?? [];
  const isIgnored = currentIgnored.includes(url);

  let newIgnored: string[];
  if (isIgnored) {
    newIgnored = currentIgnored.filter((u) => u !== url);
  } else {
    newIgnored = [...currentIgnored, url];
  }

  // Create a new extra object to ensure reactivity
  const newExtra = {
    ...props.message.extra,
    ignored_media: newIgnored.length > 0 ? newIgnored : undefined,
  };
  if (newExtra.ignored_media === undefined) {
    delete newExtra.ignored_media;
  }

  chatStore.updateMessageObject(props.index, { extra: newExtra });
}

function handleContentClick(event: MouseEvent) {
  if (isSelectionMode.value) return;

  const target = event.target as HTMLElement;
  if (target.tagName === 'IMG' && target.classList.contains('message-content-image')) {
    const imgElement = target as HTMLImageElement;
    const src = imgElement.src;
    const alt = imgElement.alt || t('chat.media.inlineImage');

    const tools = computed<ZoomedAvatarTool[]>(() => {
      const currentIgnored = props.message.extra.ignored_media ?? [];
      const isIgnored = currentIgnored.includes(src);

      return [
        {
          id: 'toggle-ignore-image',
          icon: isIgnored ? 'eye' : 'eye-slash',
          title: isIgnored ? t('chat.buttons.unignoreImage') : t('chat.buttons.ignoreImage'),
          onClick: () => {
            toggleIgnoredMedia(src);
          },
        },
      ];
    });

    uiStore.toggleZoomedAvatar({
      src,
      charName: alt,
      tools,
    });
  }
}

const isLastMessage = computed(
  () => !!chatStore.activeChat?.messages.length && props.index === chatStore.activeChat?.messages.length - 1,
);
const hasSwipes = computed(() => Array.isArray(props.message.swipes) && props.message.swipes.length >= 1);
const canSwipe = computed(() => !props.message.is_user && hasSwipes.value && isLastMessage.value);

function swipe(direction: 'left' | 'right') {
  chatStore.swipeMessage(props.index, direction);
}

function startEditing() {
  const contentHeight = messageContent.value?.getBoundingClientRect().height;
  editTextareaHeight.value = contentHeight && contentHeight > 0 ? `${Math.ceil(contentHeight)}px` : undefined;
  chatStore.startEditing(props.index);
}

function saveEdit() {
  const reasoningToSave = isEditingReasoning.value ? editedReasoning.value : undefined;
  chatStore.saveMessageEdit(editedContent.value, reasoningToSave);

  if (
    !settingsStore.settings.chat.regenerateOnEdit ||
    props.index === 0 ||
    props.message.is_system ||
    chatStore.isGenerating ||
    !props.message.is_user
  ) {
    return;
  }

  // Last or second-to-last user message edited
  if (props.index >= chatStore.activeChat!.messages.length - 2) {
    if (isLastMessage.value) {
      chatStore.generateResponse(GenerationMode.NEW);
    } else {
      const nextMessage = chatStore.activeChat!.messages[props.index + 1];
      const isNextMessageBot = !nextMessage.is_user && !nextMessage.is_system;
      if (isNextMessageBot) {
        chatStore.generateResponse(GenerationMode.ADD_SWIPE);
      }
    }
  }
}

function handleEditKeydown(event: KeyboardEvent) {
  if (event.ctrlKey && event.key === 'Enter') {
    event.preventDefault();
    saveEdit();
  }
}

function cancelEdit() {
  chatStore.cancelEditing();
}

function toggleReasoningEdit() {
  isEditingReasoning.value = !isEditingReasoning.value;
  if (!isEditingReasoning.value) {
    editedReasoning.value = '';
  }
}

async function copyMessage() {
  try {
    await navigator.clipboard.writeText(props.message.mes);
  } catch (err) {
    toast.error(t('chat.copy.error'));
    console.error('Failed to copy text: ', err);
  }
}

async function handleDeleteClick() {
  const message = props.message;
  const swipesArray = Array.isArray(message.swipes) ? message.swipes : [];
  const canDeleteSwipe = !message.is_user && swipesArray.length > 1 && isLastMessage.value;

  // Check if this is part of a tool chain that will be deleted
  const hasToolChain = props.toolSteps && props.toolSteps.length > 0;

  const performDelete = async (isSwipeDelete: boolean) => {
    try {
      if (isSwipeDelete) {
        await chatStore.deleteSwipe(props.index, message.swipe_id ?? 0);
      } else {
        // deleteMessage now handles tool chain deletion automatically
        await chatStore.deleteMessage(props.index);
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (e: any) {
      if (e.message === 'cannot_delete_last_swipe') {
        toast.error(t('chat.delete.lastSwipeError'));
      }
    }
  };

  if (!settingsStore.settings.chat.confirmMessageDelete) {
    await performDelete(canDeleteSwipe);
    return;
  }

  const DELETE_MESSAGE_RESULT = 2;
  let popupConfig: PopupShowOptions = {};

  if (canDeleteSwipe) {
    const content = hasToolChain
      ? t('chat.delete.confirmSwipeMessageWithToolChain', { count: props.toolSteps!.length })
      : t('chat.delete.confirmSwipeMessage');

    popupConfig = {
      title: t('chat.delete.confirmTitle'),
      content,
      type: POPUP_TYPE.CONFIRM,
      customButtons: [
        { text: t('chat.delete.deleteSwipe'), result: POPUP_RESULT.AFFIRMATIVE, isDefault: true },
        { text: t('chat.delete.deleteMessage'), result: DELETE_MESSAGE_RESULT },
        { text: t('common.cancel'), result: POPUP_RESULT.CANCELLED },
      ],
    };
  } else {
    const content = hasToolChain
      ? t('chat.delete.confirmMessageWithToolChain', { count: props.toolSteps!.length })
      : t('chat.delete.confirmMessage');

    popupConfig = {
      title: t('chat.delete.confirmTitle'),
      content,
      type: POPUP_TYPE.CONFIRM,
      okButton: 'common.delete',
      cancelButton: 'common.cancel',
    };
  }

  const { result } = await popupStore.show(popupConfig);

  if (result === POPUP_RESULT.AFFIRMATIVE) {
    await performDelete(canDeleteSwipe); // Delete swipe or message (if not swipe-deletable)
  } else if (result === DELETE_MESSAGE_RESULT) {
    await performDelete(false); // Explicitly delete message
  }
}

function moveUp() {
  chatStore.moveMessage(props.index, 'up');
}

function moveDown() {
  chatStore.moveMessage(props.index, 'down');
}

async function showPromptItemization() {
  const data = promptStore.getItemizedPrompt(props.index, props.message.swipe_id ?? 0);
  if (!data) return;

  await popupStore.show({
    title: t('chat.itemization.title'),
    type: POPUP_TYPE.DISPLAY,
    wide: true,
    large: true,
    component: markRaw(PromptItemizationPopup),
    componentProps: { data },
    okButton: true,
  });
}

function toggleHidden() {
  chatStore.updateMessageObject(props.index, { is_system: !props.message.is_system });
}

function toggleToolStep(stepIndex: number) {
  if (collapsedToolSteps.value.has(stepIndex)) {
    collapsedToolSteps.value.delete(stepIndex);
  } else {
    collapsedToolSteps.value.add(stepIndex);
  }
}

const editTools = computed<TextareaToolDefinition[]>(() => {
  return [
    {
      id: 'confirm-edit',
      icon: 'fa-check',
      title: t('chat.buttons.confirmEdit'),
      variant: 'confirm',
      onClick: () => saveEdit(),
    },
    {
      id: 'toggle-reasoning',
      icon: 'fa-lightbulb',
      title: t('chat.buttons.addReasoning'),
      active: isEditingReasoning.value,
      onClick: () => toggleReasoningEdit(),
    },
    {
      id: 'move-up',
      icon: 'fa-chevron-up',
      title: t('chat.buttons.moveUp'),
      onClick: () => moveUp(),
    },
    {
      id: 'move-down',
      icon: 'fa-chevron-down',
      title: t('chat.buttons.moveDown'),
      onClick: () => moveDown(),
    },
    {
      id: 'cancel-edit',
      icon: 'fa-xmark',
      title: t('common.cancel'),
      variant: 'danger',
      onClick: () => cancelEdit(),
    },
  ];
});
</script>

<template>
  <article
    class="message"
    :class="{
      'is-user': message.is_user,
      'is-bot': !message.is_user,
      'is-selected': isSelected,
      'is-selection-mode': isSelectionMode,
      'animations-disabled': animationsDisabled,
      'is-system-message': message.is_system,
      'is-small-sys': isSmallSys,
    }"
    :data-message-index="index"
    :aria-label="`${props.message.name} - ${formattedTimestamp}`"
    @click="handleSelectionClick"
  >
    <!-- Selection Overlay -->
    <div v-if="isSelectionMode" class="message-selection-overlay" aria-hidden="true">
      <div class="selection-checkbox" :class="{ checked: isSelected }">
        <i v-if="isSelected" class="fa-solid fa-check"></i>
      </div>
    </div>

    <div class="message-avatar-wrapper">
      <div
        class="message-avatar"
        role="button"
        tabindex="0"
        :aria-label="props.message.name"
        @click.stop="handleAvatarClick"
        @keydown.enter.stop.prevent="handleAvatarClick"
        @keydown.space.stop.prevent="handleAvatarClick"
      >
        <SmartAvatar :urls="[avatarUrls.thumbnail]" :alt="`${props.message.name} Avatar`" />
      </div>
      <div class="message-id">#{{ index }}</div>
      <div v-if="message.extra.reasoning_duration" class="message-timer">
        {{ message.extra.reasoning_duration.toFixed(1) }}s
      </div>
      <div v-if="message.extra.token_count" class="message-token-count" :title="t('chat.metrics.tokenCount')">
        {{ message.extra.token_count }}t
      </div>
      <div v-if="formattedTokensPerSecond" class="message-token-rate" :title="t('chat.metrics.tokensPerSecond')">
        {{ formattedTokensPerSecond }}tps
      </div>
    </div>

    <div class="message-main">
      <div class="message-header">
        <div class="message-name-block">
          <span class="message-name">{{ props.message.name }}</span>
          <small class="message-timestamp">{{ formattedTimestamp }}</small>
        </div>

        <!-- Buttons for Normal Mode -->
        <div v-show="!isEditing && !isSelectionMode" class="message-buttons">
          <template v-for="button in extensionButtons.start" :key="button.id">
            <component
              :is="button.component"
              v-if="button.component"
              v-bind="button.props"
              :message="message"
              :index="index"
            />
            <Button
              v-else
              variant="ghost"
              :icon="button.icon"
              :title="button.title"
              @click.stop="button.onClick?.(index, message)"
            />
          </template>
          <Button
            v-if="hasItemizedPrompt && !isSmallSys"
            variant="ghost"
            icon="fa-square-poll-horizontal"
            :title="t('chat.buttons.itemization')"
            @click="showPromptItemization"
          />
          <Button variant="ghost" icon="fa-copy" :title="t('chat.buttons.copyMessage')" @click="copyMessage" />
          <Button
            v-if="!isSmallSys"
            variant="ghost"
            :icon="message.is_system ? 'fa-eye' : 'fa-eye-slash'"
            :title="message.is_system ? t('chat.buttons.showInPrompt') : t('chat.buttons.hideFromPrompt')"
            @click="toggleHidden"
          />
          <Button v-if="!isSmallSys" variant="ghost" icon="fa-pencil" :title="t('common.edit')" @click="startEditing" />
          <Button
            icon="fa-trash-can"
            variant="danger"
            :title="t('chat.buttons.deleteMessage')"
            @click="handleDeleteClick"
          />
          <template v-for="button in extensionButtons.end" :key="button.id">
            <component
              :is="button.component"
              v-if="button.component"
              v-bind="button.props"
              :message="message"
              :index="index"
            />
            <Button
              v-else
              variant="ghost"
              :icon="button.icon"
              :title="button.title"
              @click.stop="button.onClick?.(index, message)"
            />
          </template>
        </div>
      </div>

      <component
        :is="decoration.component"
        v-for="decoration in extensionDecorations"
        :key="decoration.id"
        v-bind="decoration.props"
        :message="message"
        :index="index"
      />

      <!-- Merged Tool Steps Visualization -->
      <div v-if="!isEditing && props.toolSteps && props.toolSteps.length > 0" class="message-tool-steps">
        <div
          class="message-tool-steps-header"
          role="button"
          tabindex="0"
          :aria-expanded="!isToolStepsCollapsed"
          @click.stop="isToolStepsCollapsed = !isToolStepsCollapsed"
          @keydown.enter.stop.prevent="isToolStepsCollapsed = !isToolStepsCollapsed"
          @keydown.space.stop.prevent="isToolStepsCollapsed = !isToolStepsCollapsed"
        >
          <span>
            <i class="fa-solid fa-screwdriver-wrench"></i>
            {{ t('chat.toolSteps.title', { count: props.toolSteps.length }) }}
          </span>
          <i
            class="fa-solid"
            :class="isToolStepsCollapsed ? 'fa-chevron-down' : 'fa-chevron-up'"
            aria-hidden="true"
          ></i>
        </div>
        <transition :name="expandTransitionName" :css="chatTransitionsEnabled">
          <div v-show="!isToolStepsCollapsed" class="message-tool-steps-content">
            <div
              v-for="step in formattedToolSteps"
              :key="step.index"
              class="tool-step-item"
              :class="{ 'is-system': step.isSystem }"
            >
              <div
                class="tool-step-meta"
                role="button"
                tabindex="0"
                @click="toggleToolStep(step.index)"
                @keydown.enter.prevent="toggleToolStep(step.index)"
                @keydown.space.prevent="toggleToolStep(step.index)"
              >
                <div class="tool-step-info">
                  <i v-if="step.isAssistant" class="fa-solid fa-code-branch" :title="t('chat.toolSteps.call')"></i>
                  <i v-else class="fa-solid fa-terminal" :title="t('chat.toolSteps.output')"></i>
                  <span v-if="step.isAssistant && step.toolNames" class="tool-names">{{ step.toolNames }}</span>
                  <span v-else-if="!step.isAssistant" class="tool-names">{{ t('chat.toolSteps.outputShort') }}</span>
                </div>
                <i
                  class="fa-solid"
                  :class="collapsedToolSteps.has(step.index) ? 'fa-chevron-down' : 'fa-chevron-up'"
                ></i>
              </div>
              <transition :name="expandTransitionName" :css="chatTransitionsEnabled">
                <div v-show="!collapsedToolSteps.has(step.index)" class="tool-step-body">
                  <div v-if="step.hasReasoning" class="message-reasoning">
                    <div class="message-reasoning-header">
                      <span>{{ t('chat.reasoning.title') }}</span>
                    </div>
                    <!-- eslint-disable-next-line vue/no-v-html -->
                    <div class="message-reasoning-content" v-html="step.reasoning"></div>
                  </div>
                  <!-- eslint-disable-next-line vue/no-v-html -->
                  <div class="message-content" v-html="step.content"></div>
                </div>
              </transition>
            </div>
          </div>
        </transition>
      </div>

      <div v-if="!isEditing && hasReasoning" class="message-reasoning">
        <div
          class="message-reasoning-header"
          role="button"
          tabindex="0"
          :aria-expanded="!isReasoningCollapsed"
          :aria-label="t('chat.reasoning.title')"
          @click.stop="isReasoningCollapsed = !isReasoningCollapsed"
          @keydown.enter.stop.prevent="isReasoningCollapsed = !isReasoningCollapsed"
          @keydown.space.stop.prevent="isReasoningCollapsed = !isReasoningCollapsed"
        >
          <span>{{ t('chat.reasoning.title') }}</span>
          <i
            class="fa-solid"
            :class="isReasoningCollapsed ? 'fa-chevron-down' : 'fa-chevron-up'"
            aria-hidden="true"
          ></i>
        </div>
        <transition :name="expandTransitionName" :css="chatTransitionsEnabled">
          <!-- eslint-disable-next-line vue/no-v-html -->
          <div v-show="!isReasoningCollapsed" class="message-reasoning-content" v-html="formattedReasoning"></div>
        </transition>
      </div>

      <!-- Main Content Area with conditional collapse for SmallSys -->
      <div v-if="!isEditing && formattedContent">
        <!-- System Collapse Header -->
        <div
          v-if="isSmallSys"
          class="message-system-header"
          role="button"
          tabindex="0"
          @click.stop="isContentCollapsed = !isContentCollapsed"
          @keydown.enter.stop.prevent="isContentCollapsed = !isContentCollapsed"
          @keydown.space.stop.prevent="isContentCollapsed = !isContentCollapsed"
        >
          <span>{{ isContentCollapsed ? t('common.expand') : t('common.collapse') }}</span>
          <i class="fa-solid" :class="isContentCollapsed ? 'fa-chevron-down' : 'fa-chevron-up'"></i>
        </div>

        <transition :name="isSmallSys ? expandTransitionName : undefined" :css="chatTransitionsEnabled">
          <!-- eslint-disable-next-line vue/no-v-html -->
          <div
            v-show="!isSmallSys || !isContentCollapsed"
            ref="messageContent"
            class="message-content"
            @click="handleContentClick"
            v-html="formattedContent"
          ></div>
        </transition>
      </div>

      <div v-if="!isEditing && hasAttachments" class="message-media-container">
        <div
          v-for="item in attachmentMediaItems"
          :key="item.key"
          class="media-item"
          role="button"
          tabindex="0"
          :aria-label="t('chat.media.viewMedia', { title: item.title || item.type })"
          @click.stop="handleAttachmentClick(item)"
          @keydown.enter.stop.prevent="handleAttachmentClick(item)"
          @keydown.space.stop.prevent="handleAttachmentClick(item)"
        >
          <img v-if="item.type === 'image'" :src="item.src" :alt="item.title || t('chat.media.imageContent')" />
          <div v-else class="media-placeholder">
            <i v-if="item.type === 'video'" class="fa-solid fa-film"></i>
            <i v-else-if="item.type === 'audio'" class="fa-solid fa-volume-high"></i>
            <i v-else class="fa-solid fa-file"></i>
            <span>{{ item.title || item.type }}</span>
          </div>
        </div>
      </div>

      <div v-show="isEditing" class="message-edit-area">
        <transition :name="expandTransitionName" :css="chatTransitionsEnabled">
          <div v-show="isEditingReasoning" class="message-reasoning-edit-area">
            <Textarea
              v-model="editedReasoning"
              identifier="chat.edit_message"
              :label="t('chat.reasoning.title')"
              :rows="3"
              resizable
              allow-maximize
            />
          </div>
        </transition>
        <Textarea
          ref="editTextarea"
          v-model="editedContent"
          identifier="chat.edit_message"
          :rows="minEditTextareaRows"
          :height="editTextareaHeight"
          resizable
          allow-maximize
          :tools="editTools"
          @keydown="handleEditKeydown"
        />
      </div>

      <div v-show="canSwipe && !isSelectionMode" class="message-footer">
        <div class="message-swipe-controls">
          <i
            class="swipe-arrow fa-solid fa-chevron-left"
            role="button"
            tabindex="0"
            :title="t('chat.buttons.swipeLeft')"
            :aria-label="t('chat.buttons.swipeLeft')"
            @click="swipe('left')"
            @keydown.enter.prevent="swipe('left')"
            @keydown.space.prevent="swipe('left')"
          ></i>
          <span class="swipe-counter" aria-live="polite"
            >{{ (message.swipe_id ?? 0) + 1 }} / {{ message.swipes?.length ?? 0 }}</span
          >
          <i
            class="swipe-arrow fa-solid fa-chevron-right"
            role="button"
            tabindex="0"
            :title="t('chat.buttons.swipeRight')"
            :aria-label="t('chat.buttons.swipeRight')"
            @click="swipe('right')"
            @keydown.enter.prevent="swipe('right')"
            @keydown.space.prevent="swipe('right')"
          ></i>
        </div>
      </div>
    </div>
  </article>
</template>
