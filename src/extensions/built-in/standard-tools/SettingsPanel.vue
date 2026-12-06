<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { Button, Checkbox, FormItem, Input } from '../../../components/UI';
import type { ExtensionAPI } from '../../../types';
import { useExtensionSettings } from '../_shared/composables/use-extension-settings';
import { getBrowserStatus, installBrowser, type BrowserStatus } from './browserFetching';
import { DEFAULT_SETTINGS, type StandardToolsSettings } from './types';

const props = defineProps<{
  api: ExtensionAPI<StandardToolsSettings>;
}>();

const t = props.api.i18n.t;
const settings = useExtensionSettings<StandardToolsSettings>(props.api, { ...DEFAULT_SETTINGS }, (saved) => ({
  ...DEFAULT_SETTINGS,
  ...(saved ?? {}),
}));

const getResetTool = (field: keyof StandardToolsSettings) => ({
  id: 'reset',
  title: t('common.reset'),
  icon: 'fa-undo',
  onClick: ({ setValue }: { value: string; setValue: (val: string) => void }) => {
    setValue(String(DEFAULT_SETTINGS[field]));
  },
});

const browserStatus = ref<BrowserStatus | null>(null);
const browserRequestError = ref('');
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let unmounted = false;

async function refreshBrowserStatus(request: () => Promise<BrowserStatus> = getBrowserStatus) {
  try {
    browserStatus.value = await request();
    browserRequestError.value = '';
  } catch (error) {
    browserRequestError.value = (error as Error).message;
  }
  // The install runs on the server for minutes; follow its progress while this panel is open.
  if (browserStatus.value?.state === 'installing' && !unmounted) {
    pollTimer = setTimeout(() => refreshBrowserStatus(), 1000);
  }
}

onMounted(() => refreshBrowserStatus());
onUnmounted(() => {
  unmounted = true;
  if (pollTimer) clearTimeout(pollTimer);
});
</script>

<template>
  <div class="standard-tools-settings">
    <div class="settings-group">
      <h3>{{ t('extensionsBuiltin.standardTools.network') }}</h3>
      <div class="settings-row"></div>
      <FormItem
        :label="t('extensionsBuiltin.standardTools.corsProxy')"
        :description="t('extensionsBuiltin.standardTools.corsProxyHint')"
      >
        <Input v-model="settings.corsProxy" :tools="[getResetTool('corsProxy')]" />
      </FormItem>
      <FormItem
        :label="t('extensionsBuiltin.standardTools.browserFetching')"
        :description="t('extensionsBuiltin.standardTools.browserFetchingHint')"
      >
        <div class="browser-fetching">
          <span v-if="browserStatus?.state === 'installed'">
            {{ t('extensionsBuiltin.standardTools.browserInstalled') }}
          </span>
          <template v-else-if="browserStatus?.state === 'installing'">
            <Button :loading="true" :label="t('extensionsBuiltin.standardTools.browserInstalling')" />
            <span class="browser-fetching-progress">{{ browserStatus.progress }}</span>
          </template>
          <Button
            v-else-if="browserStatus?.state === 'not-installed'"
            icon="fa-download"
            :label="t('extensionsBuiltin.standardTools.browserInstall')"
            @click="refreshBrowserStatus(installBrowser)"
          />
          <pre v-if="browserStatus?.error" class="browser-fetching-error">{{ browserStatus.error }}</pre>
          <span v-if="browserRequestError" class="browser-fetching-error">{{ browserRequestError }}</span>
        </div>
      </FormItem>
    </div>

    <div class="settings-group">
      <h3>{{ t('extensionsBuiltin.standardTools.webSearch') }}</h3>
      <div class="settings-row"></div>
      <FormItem
        :label="t('extensionsBuiltin.standardTools.maxResults')"
        :description="t('extensionsBuiltin.standardTools.maxResultsHint')"
      >
        <Input
          v-model.number="settings.webSearchMaxResults"
          type="number"
          :min="1"
          :max="20"
          :tools="[getResetTool('webSearchMaxResults')]"
        />
      </FormItem>
    </div>

    <div class="settings-group">
      <h3>{{ t('extensionsBuiltin.standardTools.urlInspector') }}</h3>
      <div class="settings-row"></div>
      <FormItem
        :label="t('extensionsBuiltin.standardTools.maxContentLength')"
        :description="t('extensionsBuiltin.standardTools.maxContentLengthHint')"
      >
        <Input
          v-model.number="settings.urlInspectorMaxContentLength"
          type="number"
          :min="100"
          :step="500"
          :tools="[getResetTool('urlInspectorMaxContentLength')]"
        />
      </FormItem>
      <FormItem
        :label="t('extensionsBuiltin.standardTools.useFandomApi')"
        :description="t('extensionsBuiltin.standardTools.useFandomApiHint')"
      >
        <Checkbox v-model="settings.useFandomApi" :label="t('extensionsBuiltin.standardTools.enabled')" />
      </FormItem>
    </div>
  </div>
</template>

<style scoped>
.standard-tools-settings {
  display: flex;
  flex-direction: column;
  gap: 24px;
  padding: 10px;
}

.settings-group {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--theme-border-color);
}

.settings-group:last-child {
  border-bottom: none;
}

.settings-group h3 {
  margin: 0 0 8px 0;
  font-size: 1.1em;
  font-weight: 600;
  color: var(--theme-text-color);
}

.settings-row {
  display: flex;
  align-items: center;
}

.browser-fetching {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
}

.browser-fetching-progress {
  font-family: var(--font-family-mono);
  font-size: 0.85em;
  opacity: 0.8;
}

.browser-fetching-error {
  margin: 0;
  max-height: 200px;
  overflow: auto;
  white-space: pre-wrap;
  color: var(--color-accent-red);
}
</style>
