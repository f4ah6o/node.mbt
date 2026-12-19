(async () => {
  const output = document.getElementById('report');
  const read = path => {
    const req = new XMLHttpRequest();
    req.open('GET', path, false);
    req.send();
    if (req.status !== 200) throw new Error('Fixture read failed: ' + path);
    return req.responseText;
  };
  const globals = ['console','atob','btoa','Blob','File','TextEncoder','TextDecoder','structuredClone'];
  const initial = globals.map(name => globalThis[name]);
  const isolated = () => typeof process === 'undefined' && typeof require === 'undefined' &&
    typeof module === 'undefined' && typeof Buffer === 'undefined' && typeof global === 'undefined' &&
    typeof __nodeMbt === 'undefined' && globals.every((name, i) => globalThis[name] === initial[i]);
  const observed = {agent:navigator.userAgent, before:isolated(), tests:[]};
  try {
    const {cases, files, cwd} = JSON.parse(read('/plan.json'));
    const sources = new Map();
    const readText = path => {
      if (!sources.has(path)) sources.set(path, read('/source/' + encodeURIComponent(path)));
      return sources.get(path);
    };
    for (const {name, entry, args, env, wait} of cases) {
      const options = {cwd, entry, args, env, files, readText};
      let clicks = 0;
      const count = event => { if (event.target instanceof HTMLButtonElement) clicks++; };
      document.addEventListener('click', count, true);
      const result = wait ? await NodeMbt.runAsync(options) : NodeMbt.run(options);
      document.removeEventListener('click', count, true);
      observed.tests.push({name, result, restored:isolated(), clicks});
    }
  } catch (e) {
    observed.error = String(e) + '\n' + e.stack;
  }
  output.textContent = JSON.stringify(observed);
})();
