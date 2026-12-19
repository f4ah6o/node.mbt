<script setup>
import { computed, onMounted, ref } from 'vue';
const props = defineProps({ item: { type: Object, required: true } });
const amount = ref(2);
const total = computed(() => amount.value * props.item.price);
onMounted(() => { document.body.dataset.hydrated = 'yes'; });
</script>

<template>
  <article class="card">
    <h1>{{ item.name }}</h1>
    <output>{{ total }}</output>
    <button type="button" @click="amount++">追加</button>
  </article>
</template>

<style scoped>
.card { display: grid; grid-template-columns: 3fr 1fr; }
.card button { color: #057; }
</style>
