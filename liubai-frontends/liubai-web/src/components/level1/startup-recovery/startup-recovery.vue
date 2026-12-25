<script setup lang="ts">
import { useI18n } from "vue-i18n"
import { useGlobalStateStore } from "~/hooks/stores/useGlobalStateStore"
import { CloudEventBus } from "~/utils/cloud/CloudEventBus"
import { useRoute } from "vue-router"
import cui from "~/components/custom-ui"

const state = useGlobalStateStore()
const route = useRoute()
const { t } = useI18n()

async function confirmLogout() {
  const result = await cui.showModal({
    title_key: "tip.recovery_logout",
    content_key: "setting.logout_bd",
  })
  if(result.confirm && state.startupRecovery === "failed") CloudEventBus.toLogout()
}
</script>

<template>
  <div
    v-if="state.startupRecovery !== 'idle' && route.meta.inApp !== false"
    class="recovery-container"
  >
    <div class="recovery-box">
      <p class="recovery-message" role="status">{{ t(state.startupRecovery === 'failed' ? 'tip.recovery_failed' : 'tip.recovering_data') }}</p>
      <div v-if="state.startupRecovery === 'failed'" class="recovery-actions">
        <button type="button" @click="CloudEventBus.retryStartup()">{{ t('tip.retry') }}</button>
        <button type="button" class="logout-button" @click="confirmLogout">{{ t('tip.recovery_logout') }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.recovery-container {
  position: fixed;
  inset: 0;
  z-index: 4900;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, .5);
}
.recovery-box {
  box-sizing: border-box;
  width: 90%;
  max-width: 420px;
  padding: 24px;
  border-radius: 12px;
  background: var(--bg-color, #fff);
  color: var(--main-normal, #1f2429);
  text-align: center;
  line-height: 1.6;
}
.recovery-message {
  margin: 0;
}
.recovery-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 16px;
}
button {
  padding: 8px 24px;
  border: 1px solid currentColor;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.logout-button {
  border-color: transparent;
  text-decoration: underline;
}
</style>
