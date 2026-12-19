(() => {
  const output = document.getElementById('report');
  const read = path => {
    const req = new XMLHttpRequest();
    req.open('GET', path, false);
    req.send();
    if (req.status !== 200) throw new Error('Fixture read failed: ' + path);
    return req.responseText;
  };
  const isolated = () => typeof process === 'undefined' && typeof require === 'undefined' &&
    typeof module === 'undefined' && typeof Buffer === 'undefined';
  const observed = {agent:navigator.userAgent, before:isolated(), tests:[]};
  try {
    const {cases, files, cwd} = JSON.parse(read('/plan.json'));
    const sources = new Map();
    const readText = path => {
      if (!sources.has(path)) sources.set(path, read('/source/' + encodeURIComponent(path)));
      return sources.get(path);
    };
    for (const {name, entry, args} of cases) {
      const result = NodeMbt.run({cwd, entry, args, files, readText});
      observed.tests.push({name, result, restored:isolated()});
    }
  } catch (e) {
    observed.error = String(e) + '\n' + e.stack;
  }
  output.textContent = JSON.stringify(observed);
})();
