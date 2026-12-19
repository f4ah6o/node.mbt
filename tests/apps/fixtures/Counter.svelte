<script>
  let { count, label } = $props();
  const value = $derived(count * 2);
</script>

<article class="card"><strong>{label}</strong> {value}</article>

<style>
  .card { display: flex; }
</style>
