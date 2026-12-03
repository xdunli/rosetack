(() => {
  const url = document.getElementById('url');
  const stateEl = document.getElementById('state');
  const routesEl = document.getElementById('routes');
  const prefetchEl = document.getElementById('prefetch');

  const READ = `(function () {
    var r = window.__rosetack;
    if (!r || typeof r.state !== 'function') return JSON.stringify({ rosetack: false });
    var out = { rosetack: true, url: location.pathname };
    try { out.state = JSON.parse(r.state()); } catch (e) { out.state = '(unreadable: ' + e + ')'; }
    try { out.routes = typeof r.routes === 'function' ? r.routes() : null; }
    catch (e) { out.routes = '(unreadable: ' + e + ')'; }
    try { out.prefetch = typeof r.prefetch === 'function' ? r.prefetch() : null; }
    catch (e) { out.prefetch = '(unreadable: ' + e + ')'; }
    return JSON.stringify(out);
  })()`;

  const show = (el, value, dim) => {
    el.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    el.classList.toggle('dim', !!dim);
  };

  const showRoutes = (value) => {
    if (!Array.isArray(value)) {
      show(routesEl, value ?? '(the seam exposed no route table)', true);
      return;
    }
    routesEl.classList.toggle('dim', value.length === 0);
    routesEl.textContent = value.length === 0
      ? '(this bundle carries no routes)'
      : value.map((pattern) => `  ${pattern}`).join('\n') + `\n${value.length} route${value.length === 1 ? '' : 's'} in this bundle`;
  };

  const showPrefetch = (value) => {
    if (!value || typeof value !== 'object') {
      show(prefetchEl, value ?? '(the seam answered nothing)', true);
      return;
    }
    const lines = [
      `mode: ${value.mode}   cached: ${value.cached}/4   pending: ${value.pending}`,
      `network: ${value.network ? 'ok' : 'save-data or slow link - prefetch disabled'}`,
    ];
    if (Array.isArray(value.entries) && value.entries.length > 0) {
      lines.push('', 'cached renders:', ...value.entries.map((p) => `  ${p}`));
    }
    prefetchEl.classList.toggle('dim', value.cached === 0);
    prefetchEl.textContent = lines.join('\n');
  };

  let alive = true;
  window.addEventListener('unload', () => { alive = false; });

  const read = () => {
    if (!alive) return;
    chrome.devtools.inspectedWindow.eval(READ, (result, exception) => {
      if (!alive) return;
      if (exception || !result) {
        url.textContent = exception ? `evaluation failed: ${exception.description || exception.code}` : 'no page';
        url.classList.add('dim');
        return;
      }
      let data;
      try { data = JSON.parse(result); } catch { return; }
      url.classList.remove('dim');
      if (!data.rosetack) {
        url.textContent = data.url || '(unknown)';
        stateEl.textContent = 'no rosetack runtime in this document - a zero-JS route (the compiler ships no bundle) or a page this framework did not render';
        stateEl.classList.add('dim');
        routesEl.textContent = '-';
        routesEl.classList.add('dim');
        prefetchEl.textContent = '-';
        prefetchEl.classList.add('dim');
        return;
      }
      url.textContent = data.url;
      const entries = data.state && typeof data.state === 'object' ? Object.keys(data.state) : [];
      show(stateEl, data.state, entries.length === 0);
      if (entries.length === 0) stateEl.textContent = '(no signals yet - the route declares none, or none have been read)';
      showRoutes(data.routes);
      showPrefetch(data.prefetch);
    });
  };

  read();
  setInterval(read, 1000);
})();
