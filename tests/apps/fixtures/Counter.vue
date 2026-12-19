<script setup>
const props = defineProps({ count: Number, label: String })
const value = props.count * 2
</script>
<template>
  <article class="card"><strong>{{ label }}</strong> {{ value }}</article>
</template>
<style scoped>
.card { display: flex; }
</style>
