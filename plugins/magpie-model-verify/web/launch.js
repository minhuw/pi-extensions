(() => {
  const retry = document.getElementById('retry');
  retry.onclick = () => location.reload();
  const timer = setTimeout(() => fail('The dashboard did not open. Check that the Magpie gateway and plugin are running.'), 8000);

  function fail(message) {
    clearTimeout(timer);
    document.getElementById('status').textContent = message;
    retry.hidden = false;
  }

  async function openDashboard() {
    const bridge = window.magpie;
    await bridge?.ready;
    if (!retry.hidden) return;
    const page = new URL(location.href);
    if (bridge?.service) {
      // Only the proxy under this plugin's token can serve the remote dashboard.
      const target = new URL(bridge.service, page);
      if (!/^https?:$/.test(target.protocol) || target.href !== new URL('_magpie/service/', page).href) {
        return fail('Magpie supplied an unexpected service address. Reopen the plugin from the sidebar.');
      }
      location.replace(target.href);
    } else if ((page.protocol === 'wails:' && page.host === 'localhost') || page.origin === 'http://wails.localhost') {
      // Desktop and older desktop bridges provide no proxy. An ordinary browser may be on another machine.
      location.replace('http://127.0.0.1:46783/');
    } else {
      fail('Magpie web did not provide a service address. Check that the plugin is enabled and update Magpie to a version with page service support.');
    }
  }

  return openDashboard().catch(() => fail('Could not connect to the Magpie page bridge. Reopen the plugin from the sidebar.'));
})();
