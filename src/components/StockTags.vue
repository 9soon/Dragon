<script setup>
import { computed, ref, watch } from 'vue'
import { ensureStockTags, normalizeStockCode, stockTagsOf } from '../lib/stockTags'

/* 个股标签行：省份（金色）+ 所属概念（细分，紫蓝色 chips）
   - 默认只显示前 limit 个概念，多出的收成 +N，点一下展开全部（@click.stop 不触发外层卡片的点击）
   - compact 用于表格 / 密集单行列表；没拿到标签时不占位、不编造 */
const props = defineProps({
  code: { type: [String, Number], default: '' },
  limit: { type: Number, default: 4 },
  compact: { type: Boolean, default: false },
  inline: { type: Boolean, default: false }
})

const norm = computed(() => normalizeStockCode(props.code))
const tag = computed(() => stockTagsOf(norm.value))
const open = ref(false)

watch(
  norm,
  (c) => {
    open.value = false
    if (c) ensureStockTags(c)
  },
  { immediate: true }
)

const province = computed(() => (tag.value && tag.value.province) || '')
const concepts = computed(() => (tag.value && Array.isArray(tag.value.concepts) ? tag.value.concepts : []))
const visible = computed(() => (open.value ? concepts.value : concepts.value.slice(0, Math.max(1, props.limit))))
const more = computed(() => Math.max(0, concepts.value.length - Math.max(1, props.limit)))

function toggle() {
  open.value = !open.value
}
</script>

<template>
  <span
    v-if="province || concepts.length"
    class="stag"
    :class="{ 'stag--compact': compact || inline, 'stag--inline': inline }"
  >
    <span v-if="province" class="stag-p" :title="`所属省份：${province}`">{{ province }}</span>
    <span v-for="c in visible" :key="c" class="stag-c">{{ c }}</span>
    <button v-if="more > 0" type="button" class="stag-more" @click.stop="toggle">
      {{ open ? '收起' : `+${more}` }}
    </button>
  </span>
</template>

<style scoped>
.stag {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 4px;
  margin-top: 5px;
  min-width: 0;
  max-width: 100%;
}

.stag-p,
.stag-c {
  display: inline-flex;
  align-items: center;
  height: 17px;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  line-height: 1;
  letter-spacing: 0.02em;
  white-space: nowrap;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

.stag-p {
  color: var(--gold);
  border: 1px solid var(--gold-line);
  background: var(--gold-soft);
  font-weight: 600;
}

.stag-c {
  color: #b4b6ff;
  border: 1px solid rgba(170, 147, 255, 0.24);
  background: rgba(170, 147, 255, 0.09);
}

.stag-more {
  display: inline-flex;
  align-items: center;
  height: 17px;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px dashed var(--line-strong);
  background: transparent;
  color: var(--muted);
  font-size: 10px;
  line-height: 1;
  cursor: pointer;
}

.stag-more:hover {
  color: var(--gold);
  border-color: var(--gold-line);
}

.stag--compact {
  margin-top: 3px;
  gap: 2px 3px;
}

.stag--compact .stag-p,
.stag--compact .stag-c,
.stag--compact .stag-more {
  height: 15px;
  padding: 0 4px;
  font-size: 9.5px;
  border-radius: 3px;
}

/* inline：跟在名字 / 涨幅后面的紧凑行内标签，不单独占一行 */
.stag--inline {
  display: inline-flex;
  margin: 0 0 0 4px;
  vertical-align: middle;
}
</style>
